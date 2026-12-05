import type {
  AgentToolResult,
  ExtensionAPI,
  Theme,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { cliTools, resolveRejudgeConfig } from "./config.ts";
import type { ActivitySink } from "./events.ts";
import { formatFailure, runReview } from "./review.ts";
import { savedRunLine } from "./run-summary.ts";
import { resolveReviewerToolNames } from "./runner.ts";
import {
  applyEvent,
  createProgressState,
  progressComponent,
  progressTitle,
  type ProgressSnapshot,
} from "./progress.ts";
import { reviewMode } from "./review-mode.ts";
import { cliToolsOfManifest, listRunHistory, readManifest, type RunHistory } from "./run-store.ts";

type ToolDetails = ProgressSnapshot | { history: RunHistory } | undefined;

const parameters = Type.Object({
  history: Type.Optional(Type.Boolean({ description: "List saved runs without model calls. Omit question, title, outputInstructions, and resumeRunId. Shows up to five entries, newest successful request first; question previews are limited to 2000 characters." })),
  conversationId: Type.Optional(Type.String({ description: "Your calling conversation's ID, not a Rejudge run ID. Pass whenever available, for history and review calls. Missing/blank ID or no matches falls back to the latest five runs in this directory." })),
  question: Type.Optional(Type.String({
    description: "The question or instruction for the reviewers and judge. Required unless history is true.",
  })),
  title: Type.Optional(
    Type.String({
      description:
        "A short title (a few words) for what this run is about — shown as the live progress" +
        " header, e.g. 'review the runner change' or 'pick a caching strategy'.",
    }),
  ),
  outputInstructions: Type.Optional(
    Type.String({
      description:
        "Optional output/format instructions for the final answer (e.g. a requested structure" +
        " or P0/P1/P2/P3 buckets). Honored by every reviewer and the judge.",
    }),
  ),
  resumeRunId: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "Resume a prior review run instead of starting a fresh panel. Use the run id returned" +
        " by an earlier successful rejudge call.",
    }),
  ),
});

/**
 * Compose the caller's question and optional output instructions into the single
 * prompt that is fanned out to the reviewers and carried into the judge step.
 *
 * The requested format is carried end-to-end simply by living in this prompt:
 * every reviewer receives it verbatim, and the judge sees it through their analyses
 * and is told to obey its format. Blank/omitted instructions return the question
 * unchanged.
 */
export function buildInvocationPrompt(question: string, outputInstructions?: string): string {
  const instr = outputInstructions?.trim();
  if (!instr) return question;
  return [question, "", "## Output instructions", instr].join("\n");
}

/** Join a tool result's text content into one string. */
function textContent(result: AgentToolResult<ToolDetails>): string {
  return result.content
    .filter((c): c is Extract<typeof c, { type: "text" }> => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

/**
 * Registers the single external tool `rejudge`.
 *
 * Explicit invocation only; the tool result content is the review answer plus the run id for
 * follow-ups. While it runs, a live 3-level progress block (root → judge → panel models)
 * is streamed through
 * `onUpdate` and drawn by {@link renderProgress} — the engine writes nothing to the host's
 * stdout/stderr. The caller's optional output instructions are carried end-to-end to both
 * the reviewers and judge (see {@link buildInvocationPrompt}).
 */
export default function (pi: ExtensionAPI): void {
  pi.registerTool<typeof parameters, ToolDetails>({
    name: "rejudge",
    label: "Rejudge for Pi",
    description:
      "Use Rejudge to independently review an important plan, change, or conclusion. Pass your conversationId whenever available. Before creating a new run, call with history: true to find earlier work, including after compaction. If you know resumeRunId for the relevant review in this conversation, resume directly without lookup. Follow-up code changes continue that review; independent questions or research start a new run. Strongly discouraged: resuming runs from another conversation can mix unrelated context. History never selects or resumes a run automatically.",
    parameters,
    // The tool draws its own multi-line block; don't wrap it in the default tool shell.
    renderShell: "self",
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const conversationId = params.conversationId?.trim() || undefined;
      if (params.history) {
        if (params.question !== undefined || params.title !== undefined || params.outputInstructions !== undefined || params.resumeRunId !== undefined) {
          return { content: [{ type: "text", text: "rejudge failed: history cannot be combined with question, title, outputInstructions, or resumeRunId" }], details: undefined };
        }
        const history = listRunHistory(ctx.cwd, conversationId);
        return { content: [{ type: "text", text: JSON.stringify(history, null, 2) }], details: { history } };
      }
      if (!params.question?.trim()) {
        return { content: [{ type: "text", text: "rejudge failed: question is required unless history is true" }], details: undefined };
      }

      // History remains available even when model configuration is missing or invalid.
      const { config, logRoot } = resolveRejudgeConfig(ctx.cwd);
      const prompt = buildInvocationPrompt(params.question, params.outputInstructions);
      const title = progressTitle(params.question, params.title);
      const resumeRunId = params.resumeRunId?.trim();
      if (params.resumeRunId !== undefined && !resumeRunId) {
        return {
          content: [{ type: "text", text: "rejudge failed: resumeRunId must be a non-empty string" }],
          details: undefined,
        };
      }

      // Resolve panel permissions before the first paint so the line always names the tools this
      // Pi invocation actually grants. Pi never opts into edit/write/bash.
      let reviewerTools: string[];
      try {
        reviewerTools = await resolveReviewerToolNames(ctx.cwd, false);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `rejudge failed: could not resolve reviewer tools (${message})` }],
          details: undefined,
        };
      }

      // Live progress, scoped to this tool call (a second invocation starts clean). The tree
      // is seeded with every panel + judge row up front, "waiting…" until each model starts.
      // A resumed run shows the panel it actually resumed, not today's config.
      const resumed = resumeRunId ? readManifest(resumeRunId) : undefined;
      const cliReviewers = resumed ? cliToolsOfManifest(resumed.reviewers) : cliTools(config.reviewers);
      const state = createProgressState(
        config.reviewers.map((model) => model.id),
        config.judge.id,
        title,
        prompt,
        reviewMode(resumeRunId),
        { fullTools: false, tools: reviewerTools, cli: cliReviewers },
      );

      // Each update carries an immutable clone in `details` (a late render must never see
      // mutated state); `content` stays empty until the final answer (progress is for the UI,
      // not the model's context).
      const pushUpdate = (): void => onUpdate?.({ content: [], details: structuredClone(state) });
      const sink: ActivitySink = (event) => {
        applyEvent(state, event);
        pushUpdate();
      };
      pushUpdate();

      // Refresh once a second so the live clock advances even during a long step with no
      // events. unref so the timer never keeps the host process alive.
      const ticker = setInterval(pushUpdate, 1000);
      if (typeof ticker.unref === "function") {
        ticker.unref();
      }

      try {
        // Thread the cancel signal end-to-end: aborting stops every in-flight agent.
        // Read-only by default (no `fullTools`) — the tool is a Q&A/review surface, so a
        // calling agent can't get edit/write/bash behind the user's back.
        const result = await runReview(config, prompt, {
          cwd: ctx.cwd,
          logRoot,
          signal,
          activitySink: sink,
          resumeRunId,
          conversationId,
          title,
          originalQuestion: params.question,
          reviewerTools,
        });
        // Don't throw on failure — throwing makes the host discard the whole rendered block.
        // Return instead: the final snapshot stays in `details` so the block keeps its failed
        // (red/cancelled) rows, and the failure is surfaced as the content text (no fabricated
        // answer — it names the stage/model that broke).
        const text = result.isErr()
          ? result.error.aborted
            ? "Rejudge cancelled by user."
            : `rejudge failed: ${formatFailure(result.error)}`
          : [
              result.value.answer,
              "",
              savedRunLine(result.value, { resumed: Boolean(resumeRunId), surface: "pi" }),
            ].join("\n");
        return { content: [{ type: "text", text }], details: structuredClone(state) };
      } finally {
        clearInterval(ticker);
      }
    },
    renderResult(result, options: ToolRenderResultOptions, theme: Theme) {
      const s = result.details;
      if (s && "history" in s) {
        const history = s.history;
        const count = history.runs.length;
        const summary = history.total > count ? `Found ${history.total} runs (showing ${count})` : `Found ${count} runs`;
        if (!options.expanded) return new Text(summary, 0, 0);

        const lines = [summary];
        if (history.reason === "conversation_id_missing") {
          lines.push("No conversation ID supplied; recent runs in this directory.");
        }
        if (history.reason === "conversation_not_found") {
          lines.push("No runs for this conversation; recent runs in this directory.");
        }
        for (const run of history.runs) {
          lines.push("", run.title ?? "Untitled review", `Last request: ${run.lastRequestAt ?? "unknown"}`, `Run ID: ${run.runId}`);
        }
        return new Text(lines.join("\n"), 0, 0);
      }
      const text = textContent(result);
      // No snapshot (shouldn't happen mid-run) → just show whatever text there is.
      if (!s || !Array.isArray(s.models)) return new Text(text);

      // Width-aware: the component lays the tree out for the host's viewport on each render
      // (detail column trims to fit, no wrapping). Expanded (Ctrl+O) shows the full query in
      // the header and appends the review answer.
      return progressComponent(s, theme, options.expanded, text);
    },
  });
}
