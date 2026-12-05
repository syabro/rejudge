export type ReviewMode =
  | { readonly kind: "fresh" }
  | { readonly kind: "resumed"; readonly runId: string };

/** Derive the user-visible launch mode from the actual resume parameter. */
export function reviewMode(resumeRunId?: string): ReviewMode {
  const runId = resumeRunId?.trim();
  return runId ? { kind: "resumed", runId } : { kind: "fresh" };
}

/** The unchanged flat-log mode label used by non-TTY CLI output. */
export function formatReviewMode(mode: ReviewMode): string {
  return mode.kind === "resumed"
    ? `Mode: resumed — ${mode.runId}`
    : "Mode: fresh — new panel";
}

export interface ReviewerToolPolicy {
  fullTools: boolean;
  tools: readonly string[];
  /** CLI tools in the panel — they use their own tools, so read-only does not cover them. */
  cli?: readonly string[];
}

interface ModeLineTheme {
  fg(color: "dim" | "error", text: string): string;
  bold(text: string): string;
}

export const DANGEROUS_REVIEWER_TOOLS = ["edit", "write", "bash"] as const;
const DANGEROUS_TOOLS = new Set<string>(DANGEROUS_REVIEWER_TOOLS);

/** Which safety claim the panel can honestly make. */
export type SafetyKind = "unsafe" | "mixed" | "read-only";

/** A CLI reviewer keeps its own tools, so a panel with one is neither unsafe nor read-only. */
export function safetyKind(policy: Pick<ReviewerToolPolicy, "fullTools" | "cli">): SafetyKind {
  if (policy.fullTools) return "unsafe";
  if ((policy.cli ?? []).length > 0) return "mixed";
  return "read-only";
}

/** Labels for the safety cell, one per kind. */
function safetyLabel(kind: SafetyKind, theme: ModeLineTheme): string {
  switch (kind) {
    case "unsafe":
      return theme.fg("error", theme.bold("⚠ UNSAFE"));
    case "mixed":
      return theme.fg("error", theme.bold("mixed"));
    case "read-only":
      return theme.bold("read-only");
  }
}

/** The shared TTY/Pi mode line, including the exact tools granted to panel agents. */
export function formatLiveReviewMode(
  mode: ReviewMode,
  policy: ReviewerToolPolicy,
  theme: ModeLineTheme,
): string {
  const launch = mode.kind === "resumed"
    ? `${theme.bold("Resume")} ${theme.fg("dim", mode.runId)}`
    : theme.bold("Fresh");
  const cli = policy.cli ?? [];
  // A CLI reviewer brings its own tools, so the Pi reviewers' read-only promise cannot describe
  // the whole panel — say "mixed" and name the CLI tools instead of implying they are confined.
  const safety = safetyLabel(safetyKind(policy), theme);
  const tools = policy.tools.map((tool) =>
    theme.fg(policy.fullTools && DANGEROUS_TOOLS.has(tool) ? "error" : "dim", tool)
  ).join(theme.fg("dim", ", "));
  const cliPart = cli.length > 0
    ? `${theme.fg("dim", " | ")}${theme.fg("error", `cli: ${cli.join(", ")}`)}`
    : "";

  return `${launch}${theme.fg("dim", " | ")}${safety} ${tools}${cliPart}`;
}
