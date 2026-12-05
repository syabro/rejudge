import type { ReviewerToolPolicy } from "./review-mode.ts";
import { safetyKind } from "./review-mode.ts";
import type { ReviewSuccess } from "./review.ts";

/**
 * The summary lines about a run, shared by the CLI and the Pi tool: what the panel was allowed
 * to do, and how the run can be continued.
 */

/** The safety line a plain (non-TTY) CLI run prints before it starts. */
export function flatSafetyLine(policy: Pick<ReviewerToolPolicy, "fullTools" | "cli">): string {
  const kind = safetyKind(policy);
  const cli = policy.cli ?? [];

  if (kind === "unsafe") {
    return "unsafe: inner agents can edit/write/run bash in this directory";
  }

  if (kind === "mixed") {
    return `mixed: Pi reviewers are read-only; cli reviewers (${cli.join(", ")}) use their own tools`;
  }

  return "read-only: inner agents limited to read/grep/find/ls";
}

/** Where the line is shown, which decides how a follow-up handle is spelled. */
export interface RunSummarySurface {
  resumed: boolean;
  surface: "cli" | "pi";
}

/** The final line naming the run id, and whether the run can be continued. */
export function savedRunLine(
  result: Pick<ReviewSuccess, "runId" | "resumable">,
  where: RunSummarySurface,
): string {
  if (!result.resumable) {
    return `run saved as ${result.runId} — not resumable: the panel used CLI reviewers, whose sessions end with this process`;
  }

  return where.surface === "pi" ? piLine(result.runId, where.resumed) : cliLine(result.runId, where.resumed);
}

function cliLine(id: string, resumed: boolean): string {
  if (resumed) {
    return `run ${id} extended — follow up again: rejudge --resume ${id} "<question>"`;
  }
  return `run saved as ${id} — follow up: rejudge --resume ${id} "<question>"`;
}

function piLine(id: string, resumed: boolean): string {
  const quoted = JSON.stringify(id);
  if (resumed) {
    return `Run ID: ${id} (resumed). Follow up again with resumeRunId: ${quoted}.`;
  }
  return `Run ID: ${id}. Follow up with resumeRunId: ${quoted}.`;
}
