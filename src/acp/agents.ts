import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

/**
 * Supported Agent Client Protocol reviewers. Entries differ only in the command that starts each
 * agent's ACP server. After the handshake, all three use the same protocol.
 */
export const ACP_TOOLS = ["claude", "agy", "devin"] as const;

export type AcpTool = (typeof ACP_TOOLS)[number];

export function isAcpTool(value: string): value is AcpTool {
  return (ACP_TOOLS as readonly string[]).includes(value);
}

/** Start command for a tool's ACP server, plus the install fix when it is missing. */
export interface AcpLaunch {
  command: string;
  args: string[];
  install: string;
}

/** Start table, frozen: it is configuration, not state a caller may edit. */
export const ACP_LAUNCH: Readonly<Record<AcpTool, Readonly<AcpLaunch>>> = Object.freeze({
  // Claude Code has no ACP server of its own — the adapter package wraps it over the Agent SDK.
  claude: {
    command: "claude-agent-acp",
    args: [],
    install: "npm install -g @agentclientprotocol/claude-agent-acp",
  },
  agy: { command: "agy", args: ["acp"], install: "install the agy CLI and run it once to log in" },
  devin: { command: "devin", args: ["acp"], install: "install the devin CLI and run `devin auth login`" },
});

/** Tool missing from PATH, with its executable name and the install fix. */
export interface MissingAcpTool {
  tool: AcpTool;
  command: string;
  install: string;
}

export function onPath(command: string, pathValue: string | undefined = process.env.PATH): boolean {
  for (const folder of (pathValue ?? "").split(delimiter)) {
    if (!folder) continue;

    try {
      accessSync(join(folder, command), constants.X_OK);
      return true;
    } catch {
      // Not here — keep looking.
    }
  }

  return false;
}

/**
 * Which of these tools cannot start, checked once before the panel. A missing command is the
 * failure a user meets first, and finding it here keeps it from surfacing mid-panel after the
 * other reviewers have already spent a subscription turn.
 */
export function missingAcpTools(tools: readonly AcpTool[]): MissingAcpTool[] {
  const missing: MissingAcpTool[] = [];

  for (const tool of new Set(tools)) {
    const launch = ACP_LAUNCH[tool];
    if (onPath(launch.command)) continue;

    missing.push({ tool, command: launch.command, install: launch.install });
  }

  return missing;
}

/** One sentence per missing tool, naming the absent command and the install fix. */
export function missingAcpToolMessage(missing: readonly MissingAcpTool[]): string {
  return missing
    .map((m) => `cli/${m.tool} needs "${m.command}" on PATH — ${m.install}`)
    .join("; ");
}
