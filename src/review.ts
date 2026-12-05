import { err, ok, type Result } from "neverthrow";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { SessionManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { AcpReviewer } from "./acp/reviewer.ts";
import { missingAcpToolMessage, missingAcpTools, type MissingAcpTool } from "./acp/agents.ts";
import { cliTools, parseModelSpec, type ModelSpec, type ModelSpecCli, type ModelSpecModel, type RejudgeConfig } from "./config.ts";
import { runPanel } from "./panel.ts";
import { runJudge } from "./judge.ts";
import { runJudgeStage } from "./judge-stage.ts";
import {
  createInnerAgentSession,
  emitFailedAttempt,
  runAgent,
  wrapPiSession,
  type AgentFailure,
  type AgentResult,
} from "./runner.ts";
import { JUDGE_ROLE_KEY, panelRoleKey, type ActivitySink, type RunStatus } from "./events.ts";
import { createDebugLog, type DebugLog } from "./debug-log.ts";
import {
  gcExpired,
  newRunId,
  readManifest,
  runDir,
  writeManifest,
  type RunManifest,
  type RunSessionRef,
} from "./run-store.ts";

/**
 * Why a review run failed. The result stays all-or-nothing, but a failure says which stage
 * broke, which model, the error text, and whether it was a deliberate abort.
 */
export interface ReviewFailure {
  /** Which stage failed. `resume` covers setup errors such as a missing run or cwd mismatch. */
  stage: "panel" | "judge" | "resume";
  /** The "provider/model" id that broke (or the runId for a `resume` failure). */
  model: string;
  /** Human-readable failure reason. */
  error: string;
  /** True when the cancel signal fired — a user-initiated abort, not a model fault. */
  aborted: boolean;
}

/** A successful review: one final answer plus the run id for a later follow-up. */
export interface ReviewSuccess {
  answer: string;
  /** The id of this run — pass it back as {@link ReviewOptions.resumeRunId} to follow up. */
  runId: string;
}

/** All-or-nothing review outcome. There is no partial/degraded path. */
export type ReviewResult = Result<ReviewSuccess, ReviewFailure>;

/** Options for {@link runReview}, including the persisted-run resume handle. */
export interface ReviewOptions {
  cwd?: string;
  /** Folder whose `.rejudge/logs` receives the debug log (the config's folder). Defaults to `cwd`. */
  logRoot?: string;
  signal?: AbortSignal;
  activitySink?: ActivitySink;
  fullTools?: boolean;
  reviewerTools?: readonly string[];
  promptAdds?: (string | undefined)[];
  /** Resume a prior run instead of starting fresh; `prompt` is the follow-up for its judge. */
  resumeRunId?: string;
  conversationId?: string;
  title?: string;
  originalQuestion?: string;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Add stage and abort context to one inner-agent failure. */
function toReviewFailure(
  stage: "panel" | "judge",
  failure: AgentFailure,
): ReviewFailure {
  return { stage, model: failure.model, error: failure.error, aborted: failure.aborted };
}

/** A resume setup failure (run not found, cwd mismatch, missing files) — never an abort/model fault. */
function resumeFailure(runId: string, error: string): ReviewFailure {
  return { stage: "resume", model: runId, error, aborted: false };
}

/** One-line, human-readable rendering of a failure for CLI/tool output. */
export function formatFailure(f: ReviewFailure): string {
  const where = `${f.stage} (${f.model})`;
  return f.aborted ? `${where} aborted` : `${where} failed: ${f.error}`;
}

/**
 * Run a full review — reviewer fan-out, then the judge — all-or-nothing.
 *
 * Returns `ok({answer, runId})` only when the whole panel and judge complete without a technical
 * error. With `resumeRunId` set it resumes a prior run. Success means technical completion,
 * not answer quality.
 */
export async function runReview(
  config: RejudgeConfig,
  prompt: string,
  options: ReviewOptions = {},
): Promise<ReviewResult> {
  const sink = options.activitySink;
  const runStart = Date.now();

  // Recorded on whichever path we exit by, then emitted once as the total event below.
  let status: RunStatus = "error";
  try {
    const result = options.resumeRunId
      ? await resumeRun(config, prompt, options.resumeRunId, options)
      : await freshRun(config, prompt, options);
    status = result.isOk() ? "done" : result.error.aborted ? "cancelled" : "error";
    return result;
  } finally {
    if (sink) {
      const t = Date.now();
      sink({ kind: "total", t, durationMs: t - runStart, status });
    }
  }
}

/**
 * A fresh run: collect the panel, then run the judge, persisting every session
 * to its own temp dir so the run can be resumed later (SYN-029). The manifest is written LAST, as
 * the commit marker; a failed run leaves no manifest and is reaped by {@link gcExpired} by age.
 */
async function freshRun(
  config: RejudgeConfig,
  prompt: string,
  options: ReviewOptions,
): Promise<ReviewResult> {
  const sink = options.activitySink;
  const runStart = Date.now();
  const cwd = resolve(options.cwd ?? process.cwd());

  // One per-run debug log shared by every agent (when config.debugLog is on). Best-effort —
  // createDebugLog never throws; its notices ride the sink as diagnostics, not raw stderr.
  const debugLog = config.debugLog ? createDebugLog(options.logRoot ?? cwd, sink) : undefined;

  // A CLI reviewer that cannot start fails the run before any reviewer spends a subscription
  // turn — not after the Pi models have already answered.
  const missing = missingAcpTools(cliTools(config.reviewers));
  if (missing.length > 0) {
    return err({ stage: "panel", ...reportMissingCliTools(config.reviewers, missing, sink) });
  }

  // Reap runs past the TTL before adding one, then persist this run to its own temp dir. The SDK
  // writes each session's JSONL into `dir`; we read each file path back for the manifest.
  gcExpired(Date.now());
  const runId = newRunId();
  const dir = runDir(runId);
  // Only a Pi reviewer writes a session file; a CLI reviewer has nothing to persist.
  const reviewerManagers = config.reviewers.map((reviewer) =>
    reviewer.kind === "model" ? SessionManager.create(cwd, dir) : undefined,
  );
  const judgeManager = SessionManager.create(cwd, dir);

  const panel = await runPanel(config.reviewers, prompt, {
    cwd,
    signal: options.signal,
    activitySink: options.activitySink,
    debugLog,
    fullTools: options.fullTools,
    reviewerTools: options.reviewerTools,
    promptAdds: options.promptAdds,
    sessionManagers: reviewerManagers,
  });
  if (panel.isErr()) {
    return err(toReviewFailure("panel", panel.error));
  }
  const panelEnd = Date.now();
  sink?.({ kind: "stage_end", t: panelEnd, stage: "panel", durationMs: panelEnd - runStart });

  try {
    const judge = await runJudgeStage(panel.value, sink, (askPanel) =>
      runJudge(config.judge, panel.value, askPanel, {
        cwd,
        signal: options.signal,
        activitySink: options.activitySink,
        debugLog,
        sessionManager: judgeManager,
      }),
    );
    if (judge.isErr()) {
      return err(toReviewFailure("judge", judge.error));
    }

    // Run complete → write the manifest (the commit marker) so this run is resumable.
    writeManifest({
      version: 6,
      runId,
      cwd,
      createdAt: new Date().toISOString(),
      lastRequestAt: new Date().toISOString(),
      conversationId: options.conversationId?.trim() || undefined,
      title: options.title,
      originalQuestion: options.originalQuestion ?? prompt,
      fullTools: Boolean(options.fullTools),
      reviewers: config.reviewers.map((model, index) => ({
        roleKey: panel.value[index].roleKey,
        modelId: model.id,
        level: model.level,
        kind: model.kind,
        // A CLI reviewer keeps nothing on disk; the agent holds the session and this ID loads it again.
        file: reviewerManagers[index]?.getSessionFile() ?? "",
        sessionId: panel.value[index].sessionId,
      })),
      judge: {
        roleKey: JUDGE_ROLE_KEY,
        modelId: config.judge.id,
        level: config.judge.level,
        kind: "model",
        file: judgeManager.getSessionFile() ?? "",
      },
    });
    return ok({ answer: judge.value, runId });
  } finally {
    // The reviewer sessions stay alive through the judge step (ask_panel) and are disposed here.
    // Disposal is memory-only — the persisted JSONL on disk survives for a later resume.
    await Promise.all(panel.value.map((reviewer) => reviewer.reviewer.dispose()));
  }
}

/**
 * Name the CLI reviewer that cannot start, so its progress row shows the failure instead of
 * "waiting…". `missing` is built from the same panel, so the first entry always has a slot.
 */
function reportMissingCliTools(
  reviewers: readonly ModelSpec[],
  missing: readonly MissingAcpTool[],
  sink: ActivitySink | undefined,
): AgentFailure {
  const index = reviewers.findIndex(
    (reviewer) => reviewer.kind === "cli" && reviewer.tool === missing[0].tool,
  );
  const failure: AgentFailure = {
    model: reviewers[index].id,
    error: missingAcpToolMessage(missing),
    aborted: false,
  };

  emitFailedAttempt(sink, { roleKey: panelRoleKey(index), modelId: failure.model }, failure);
  return failure;
}

/**
 * Resume a prior run: reopen its reviewer sessions (live, not re-prompted) so the judge can
 * re-query them, then prompt the restored judge with the raw follow-up. Its history already holds
 * round 1, so we deliberately do not rebuild the judge prompt (which would duplicate the reviewer
 * outputs). The reopened managers keep appending, so a further follow-up
 * resumes the extended context.
 */
async function resumeRun(
  config: RejudgeConfig,
  prompt: string,
  runId: string,
  options: ReviewOptions,
): Promise<ReviewResult> {
  const sink = options.activitySink;
  const cwd = resolve(options.cwd ?? process.cwd());

  const manifest = readManifest(runId);
  if (!manifest) {
    return err(resumeFailure(runId, "run not found or expired"));
  }
  if (resolve(manifest.cwd) !== cwd) {
    return err(resumeFailure(runId, `run belongs to a different project (${manifest.cwd})`));
  }
  const specs = manifest.reviewers.map(specOfRef);
  const unreadable = specs.findIndex((spec) => spec instanceof Error);
  if (unreadable >= 0) {
    return err(resumeFailure(runId, `reviewer ${manifest.reviewers[unreadable].modelId} cannot be reopened: ${(specs[unreadable] as Error).message}`));
  }

  // A CLI reviewer that cannot start fails the resume before any session is reopened.
  const reviewerSpecs = specs as ModelSpec[];
  const missing = missingAcpTools(cliTools(reviewerSpecs));
  if (missing.length > 0) {
    const failure = reportMissingCliTools(reviewerSpecs, missing, sink);
    return err(resumeFailure(runId, failure.error));
  }

  // Every Pi session file must still exist — SessionManager.open on a missing file silently creates
  // an EMPTY session, which would answer with no context. Fail loudly instead. A CLI reviewer
  // keeps its session in the agent's own store, which the load below checks.
  const files = [
    manifest.judge.file,
    ...manifest.reviewers.filter((reviewer) => reviewer.kind === "model").map((reviewer) => reviewer.file),
  ];
  if (files.some((f) => !f || !existsSync(f))) {
    return err(resumeFailure(runId, "session files missing (expired or partially cleaned)"));
  }

  const debugLog = config.debugLog ? createDebugLog(options.logRoot ?? cwd, sink) : undefined;

  // Reopen reviewer sessions — live but unprompted — so ask_panel can re-query them. Restore the
  // same tool policy the run used; resume never widens it.
  // All at once, like a fresh panel: a CLI agent takes seconds to start and replay its session.
  const reopened = await Promise.all(
    manifest.reviewers.map((ref, index) =>
      reopenReviewer(reviewerSpecs[index], ref, manifest.fullTools, cwd, options, debugLog),
    ),
  );
  const panel = reopened.flatMap((result) => (result.isOk() ? [result.value] : []));

  const failed = reopened.find((result) => result.isErr());
  if (failed?.isErr()) {
    await Promise.all(panel.map((reviewer) => reviewer.reviewer.dispose()));
    const { error, aborted } = failed.error;
    return err({ ...resumeFailure(runId, error), aborted });
  }

  try {
    const judge = await runJudgeStage<string, ReviewFailure>(panel, sink, async (askPanel) => {
      let judgeSession: AgentSession;
      try {
        judgeSession = await createInnerAgentSession(manifest.judge.modelId, {
          cwd,
          role: "judge",
          level: manifest.judge.level,
          askPanel,
          sessionManager: SessionManager.open(manifest.judge.file),
        });
      } catch (e) {
        return err(resumeFailure(runId, `could not reopen judge session: ${message(e)}`));
      }
      if (judgeSession.state.messages.length === 0) {
        judgeSession.dispose();
        return err(resumeFailure(runId, "judge session is empty (corrupt or wiped)"));
      }

      // runAgent prompts the restored judge session and emits its normal lifecycle events.
      const judgeSpec: ModelSpecModel = { kind: "model", id: manifest.judge.modelId, level: manifest.judge.level };
      const result = await runAgent(judgeSpec, prompt, {
        cwd,
        signal: options.signal,
        activitySink: options.activitySink,
        debugLog,
        role: "judge",
        roleKey: manifest.judge.roleKey,
        existingSession: judgeSession,
      });
      if (result.isErr()) {
        return err(toReviewFailure("judge", result.error));
      }

      await result.value.reviewer.dispose();
      return ok(result.value.text);
    });
    if (judge.isErr()) {
      return err(judge.error);
    }
    // Keep the original question and conversation: a follow-up must not relabel old context.
    // The atomic manifest write also refreshes the directory mtime used for cleanup eligibility.
    writeManifest({ ...manifest, lastRequestAt: new Date().toISOString() });
    return ok({ answer: judge.value, runId });
  } finally {
    await Promise.all(panel.map((reviewer) => reviewer.reviewer.dispose()));
  }
}

/** Reopen one saved reviewer, live but unprompted. Never rejects, so the others can be closed. */
async function reopenReviewer(
  spec: ModelSpec,
  ref: RunSessionRef,
  fullTools: boolean,
  cwd: string,
  options: ReviewOptions,
  debugLog: DebugLog | undefined,
): Promise<Result<AgentResult, AgentFailure>> {
  if (spec.kind === "cli") {
    const opened = await openSavedCliReviewer(spec, ref, fullTools, cwd, options, debugLog);
    return opened.mapErr((failure) => ({
      ...failure,
      error: `could not reopen reviewer ${ref.modelId}: ${failure.error}`,
    }));
  }

  try {
    const session = await createInnerAgentSession(ref.modelId, {
      cwd,
      role: "reviewer",
      fullTools,
      reviewerTools: options.reviewerTools,
      level: ref.level,
      sessionManager: SessionManager.open(ref.file),
    });
    // SessionManager.open on an empty/corrupt file silently starts a fresh, contextless session.
    if (session.state.messages.length === 0) {
      session.dispose();
      throw new Error(`reviewer "${ref.modelId}" session is empty`);
    }

    return ok({
      roleKey: ref.roleKey,
      modelId: ref.modelId,
      text: session.getLastAssistantText() ?? "",
      reviewer: wrapPiSession(
        session,
        { modelId: ref.modelId, roleKey: ref.roleKey, level: ref.level },
        { activitySink: options.activitySink, debugLog },
      ),
    });
  } catch (e) {
    return err({ model: ref.modelId, error: `could not reopen reviewer sessions: ${message(e)}`, aborted: false });
  }
}

/** The spec a saved reviewer ran on, or the reason its id no longer reads as one. */
function specOfRef(ref: RunSessionRef): ModelSpec | Error {
  try {
    const spec = parseModelSpec(`${ref.modelId}@${ref.level}`, `reviewer ${ref.roleKey}`);
    if (spec.kind !== ref.kind) {
      return new Error(`the manifest says kind "${ref.kind}" but the id is a ${spec.kind} id`);
    }

    return spec;
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
}

/**
 * Start a CLI reviewer's agent again and load its saved session. The turn is not prompted: the
 * judge re-queries it through `ask_panel`. A session the agent no longer has fails the resume;
 * a fresh session would answer without the conversation it is asked about.
 */
async function openSavedCliReviewer(
  spec: ModelSpecCli,
  ref: RunSessionRef,
  fullTools: boolean,
  cwd: string,
  options: ReviewOptions,
  debugLog: DebugLog | undefined,
): Promise<Result<AgentResult, AgentFailure>> {
  if (options.signal?.aborted) {
    return err({ model: ref.modelId, error: "cancelled before the session was loaded", aborted: true });
  }

  const opened = await AcpReviewer.open({
    tool: spec.tool,
    model: spec.model,
    cwd,
    roleKey: ref.roleKey,
    modelId: ref.modelId,
    level: ref.level,
    activitySink: options.activitySink,
    debugLog,
    fullTools,
    signal: options.signal,
    resumeSessionId: ref.sessionId,
  });
  if (opened.isErr()) return err(opened.error);

  return ok({ roleKey: ref.roleKey, modelId: ref.modelId, text: "", reviewer: opened.value });
}
