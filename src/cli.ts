#!/usr/bin/env node
// rejudge — local CLI for Rejudge. Ask a question and get one independently reviewed answer.
// Built into ./bin via `bun run build:cli`.
//
//   rejudge "your question here"
//   rejudge -f prompt.txt
//
// Config: reads the nearest .rejudge/config.json from <cwd> up through parent folders, else ~/.config/rejudge/config.json.
// Key: Pi reads OPENCODE_API_KEY from the environment (or its stored auth) on its own —
// the CLI never touches the key. Packaged builds resolve runtime dependencies from the
// package installation.
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { combinePromptInput, parseCliArgs, USAGE } from "./cli-args.ts";
import { cliTools, resolveRejudgeConfig } from "./config.ts";
import { progressTitle } from "./progress.ts";
import { configureHttpDispatcher } from "./http-dispatcher.ts";
import { formatFailure, runReview } from "./review.ts";
import { cliToolsOfManifest, listRunHistory, readManifest } from "./run-store.ts";
import { resolveReviewerToolNames } from "./runner.ts";
import { createStderrSink } from "./stderr-sink.ts";
import { createTtyProgress, shouldDrawLiveBlock } from "./tty-progress.ts";
import { formatReviewMode, reviewMode, type ReviewerToolPolicy } from "./review-mode.ts";
import { flatSafetyLine, savedRunLine } from "./run-summary.ts";
import { formatReviewAnswerOutput } from "./terminal-markdown.ts";

// Pi keeps Node-only OAuth flows behind variable imports. Register the statically bundled
// loaders so the single-file CLI never looks for sibling provider modules at runtime.
registerBunOAuthFlows();

// Pi sets its HTTP dispatcher from its own entry point, which this CLI does not run.
configureHttpDispatcher();

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Read the whole of stdin as UTF-8 text. Used when the prompt is piped/heredoc'd in. */
function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.resume(); // make flowing-mode intent explicit (survives a future refactor)
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

async function main(): Promise<number> {
  const args = parseCliArgs(process.argv.slice(2));

  if (args.kind === "help") {
    console.log(USAGE);
    return 0;
  }
  if (args.kind === "error") {
    console.error(`rejudge: ${args.message}\n\n${USAGE}`);
    return 1;
  }

  if (args.kind === "history") {
    console.log(JSON.stringify(listRunHistory(process.cwd(), args.conversationId), null, 2));
    return 0;
  }

  // Resolve the prompt text from a file, stdin, or a positional instruction with optional
  // non-TTY stdin payload.
  // All of this runs before config resolution, so a bad/empty prompt fails early.
  let prompt: string;
  if (args.kind === "file") {
    try {
      prompt = readFileSync(args.path, "utf8");
    } catch (err) {
      console.error(`rejudge: cannot read prompt file ${args.path} (${msg(err)})`);
      return 1;
    }
    if (prompt.trim() === "") {
      console.error(`rejudge: prompt file is empty: ${args.path}`);
      return 1;
    }
  } else if (args.kind === "stdin") {
    // A bare interactive terminal has nothing to read — print usage instead of
    // hanging on stdin waiting for input that will never come.
    if (process.stdin.isTTY) {
      console.error(`rejudge: no prompt given\n\n${USAGE}`);
      return 1;
    }
    try {
      prompt = await readStdin();
    } catch (err) {
      console.error(`rejudge: cannot read prompt from stdin (${msg(err)})`);
      return 1;
    }
    if (prompt.trim() === "") {
      console.error("rejudge: prompt on stdin is empty");
      return 1;
    }
  } else {
    prompt = args.text;
    if (!process.stdin.isTTY) {
      try {
        prompt = combinePromptInput(prompt, await readStdin());
      } catch (err) {
        console.error(`rejudge: cannot read prompt payload from stdin (${msg(err)})`);
        return 1;
      }
    }
  }

  // Resolve config: the nearest .rejudge/config.json up the folder tree, else ~/.config/. A
  // missing/invalid config is a setup error the user must fix; like every failure it exits
  // non-zero with the reason printed.
  const cwd = process.cwd();
  let config, path, logRoot;
  try {
    ({ config, path, logRoot } = resolveRejudgeConfig(cwd));
  } catch (err) {
    console.error(`rejudge: ${msg(err)}\n\n${USAGE}`);
    return 1;
  }

  const liveBlock = shouldDrawLiveBlock(process.stderr);
  // A resume restores its saved policy; current CLI flags never widen or narrow it.
  const manifest = args.resume ? readManifest(args.resume) : undefined;
  // The safety line describes the run that is actually happening: a resumed run's panel comes
  // from its manifest, not from whatever the config says today.
  const cliReviewers = manifest ? cliToolsOfManifest(manifest.reviewers) : cliTools(config.reviewers);
  if (!liveBlock) {
    console.error(`config: ${path}`);
    const showSpec = (m: { id: string; level: string }): string => `${m.id}@${m.level}`;
    console.error(`reviewers: ${config.reviewers.map(showSpec).join(", ")} | judge: ${showSpec(config.judge)}`);
  }

  // Testing-only --prompt-add-N validation needs the resolved panel size. A resume doesn't re-run
  // the panel, so a per-panel add would be silently ignored — reject the combination loudly.
  const promptAdds = args.promptAdds;
  if (promptAdds) {
    if (args.resume) {
      console.error("rejudge: --prompt-add-N can't be combined with --resume (a resume doesn't re-run the panel)");
      return 1;
    }
    for (let i = 0; i < promptAdds.length; i++) {
      if (promptAdds[i] !== undefined && i >= config.reviewers.length) {
        console.error(`rejudge: --prompt-add-${i + 1} is out of range — the panel has ${config.reviewers.length} reviewers`);
        return 1;
      }
    }
  }
  // A terminal gets only the live block; everything else keeps the unchanged flat preamble.
  const mode = reviewMode(args.resume);
  if (!liveBlock) {
    console.error(formatReviewMode(mode));
    if (args.resume) {
      console.error(`resuming run ${args.resume} (this takes a few minutes)…`);
    } else {
      console.error(flatSafetyLine({ fullTools: args.fullTools, cli: cliReviewers }));
      console.error("running Rejudge on real models (this takes a few minutes)…");
    }
  }

  let toolPolicy: ReviewerToolPolicy | undefined;
  if (liveBlock && (!args.resume || manifest)) {
    const fullTools = manifest?.fullTools ?? args.fullTools;
    try {
      toolPolicy = { fullTools, tools: await resolveReviewerToolNames(cwd, fullTools), cli: cliReviewers };
    } catch (err) {
      console.error(`rejudge: could not resolve reviewer tools (${msg(err)})`);
      return 1;
    }
  }

  // Live progress goes to stderr; the review answer owns stdout. A missing resume fails before
  // painting rather than showing a guessed policy.
  const title = progressTitle(prompt);
  const progress = toolPolicy
    ? createTtyProgress({
        reviewerModels: config.reviewers.map((model) => model.id),
        judgeModel: config.judge.id,
        title,
        mode,
        toolPolicy,
      })
    : undefined;

  // Only the review is inside the try: the block must be finalized before anything else is
  // written, or the answer would land in the middle of a frame the renderer still owns.
  let result;
  try {
    result = await runReview(config, prompt, {
      cwd,
      logRoot,
      fullTools: args.fullTools,
      resumeRunId: args.resume,
      conversationId: args.conversationId,
      title,
      originalQuestion: prompt,
      promptAdds,
      reviewerTools: toolPolicy?.tools,
      activitySink: progress ? progress.sink : liveBlock ? undefined : createStderrSink(),
    });
  } finally {
    progress?.stop();
  }

  if (result.isErr()) {
    console.error(`rejudge: ${formatFailure(result.error)}`);
    return 1;
  }
  process.stdout.write(formatReviewAnswerOutput(result.value.answer));
  // Surface the run id so a later, separate invocation can follow up (SYN-029). A resume extends
  // the same run rather than saving a new one.
  console.error(savedRunLine(result.value, { resumed: Boolean(args.resume), surface: "cli" }));
  return 0;
}

// Run only when executed as the entry, not when imported (defensive — the pure logic
// lives in cli-args.ts, so nothing should import this module). pathToFileURL works on
// every Node version, unlike `import.meta.main` (Node 24+, would silently no-op older).
const entryPath = process.argv[1];
const invokedDirectly =
  entryPath !== undefined && import.meta.url === pathToFileURL(realpathSync(entryPath)).href;

if (invokedDirectly) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`rejudge: unexpected error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      process.exit(1);
    },
  );
}
