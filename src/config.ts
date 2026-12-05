import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { ACP_TOOLS, isAcpTool, type AcpTool } from "./acp/agents.ts";

/** The reasoning levels Pi accepts (lowercase only; "off" is not one of them). */
export const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
];

/**
 * One reviewer or judge to run plus the reasoning level to run it at. In the config file the two
 * are written as a single string, `provider/model@level` (CFG-030, e.g.
 * `opencode-go/glm-5.3-flash@high`) or `cli/<tool>@level` for an installed CLI agent (PNL-092);
 * {@link parseModelSpec} splits them. The level is REQUIRED — there is no default, because a
 * forgotten level would quietly run a model with reasoning off.
 */
export type ModelSpec = ModelSpecModel | ModelSpecCli;

/** A Pi model reached with provider credentials. */
export interface ModelSpecModel {
  kind: "model";
  /** The bare `provider/model` id (no `@level` suffix). */
  id: string;
  /** Reasoning level to run this model at, parsed from the `@level` suffix. */
  level: ThinkingLevel;
}

/** An installed CLI agent, run over the Agent Client Protocol with its own tools and login. */
export interface ModelSpecCli {
  kind: "cli";
  /** The `cli/<tool>` or `cli/<tool>/<model>` id (no `@level` suffix), as written and displayed. */
  id: string;
  /** Which built-in adapter starts this agent. */
  tool: AcpTool;
  /** The agent's own model id to select. Absent means the agent keeps its default model. */
  model?: string;
  /** Reasoning level to request from the agent, when it advertises that knob. */
  level: ThinkingLevel;
}

/** The config prefix that names a CLI agent instead of a provider model. */
export const CLI_PREFIX = "cli/";

/** Two or more reviewers plus one judge, each carrying its own reasoning level. */
export interface RejudgeConfig {
  reviewers: ModelSpec[];
  judge: ModelSpec;
  /** When true, write a per-run JSONL debug log of inner-agent activity. Default false. */
  debugLog: boolean;
}

export function configPath(cwd: string): string {
  return join(cwd, ".rejudge", "config.json");
}

/**
 * Path to the user-global config, used as a fallback when no folder from the current one up to the
 * filesystem root has a `.rejudge/config.json`. Honors `XDG_CONFIG_HOME`, else `~/.config`.
 */
export function globalConfigPath(): string {
  const base = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(base, "rejudge", "config.json");
}

/** A loaded config plus the file it came from (for CLI diagnostics). */
export interface ResolvedConfig {
  config: RejudgeConfig;
  path: string;
  /** The folder that holds `.rejudge/logs`: next to a project config, else the current folder. */
  logRoot: string;
}

/**
 * Resolve config: the nearest `.rejudge/config.json` from `cwd` up through its parent folders,
 * else the user-global {@link globalConfigPath}. The nearest file wins even when it is invalid.
 * Throws a clear error naming every place it looked when nothing exists.
 */
export function resolveRejudgeConfig(cwd: string): ResolvedConfig {
  const start = resolve(cwd);
  const projectRoot = findProjectRoot(start);
  if (projectRoot) {
    const path = configPath(projectRoot);
    return { config: loadRejudgeConfigFromPath(path), path, logRoot: projectRoot };
  }

  const global = globalConfigPath();
  if (existsSync(global)) return { config: loadRejudgeConfigFromPath(global), path: global, logRoot: start };
  throw new Error(
    `no config found: looked for ${configPath(start)} and in every parent folder up to the filesystem root, then ${global}`,
  );
}

/** The nearest folder, from `start` up to the filesystem root, that contains `.rejudge/config.json`. */
function findProjectRoot(start: string): string | undefined {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(configPath(dir))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * Load and validate `<cwd>/.rejudge/config.json`.
 *
 * Valid = at least 2 non-empty reviewer model IDs + 1 non-empty judge ID in full
 * provider/model form. Throws a clear error on a missing file, malformed JSON,
 * too few reviewers, or a missing judge — Rejudge must not run on a bad config.
 */
export function loadRejudgeConfig(cwd: string): RejudgeConfig {
  return loadRejudgeConfigFromPath(configPath(cwd));
}

/** Load and validate a config from an explicit file path. See {@link loadRejudgeConfig}. */
export function loadRejudgeConfigFromPath(path: string): RejudgeConfig {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new Error(`config not found at ${path}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`config at ${path} is not valid JSON`);
  }

  const cfg = (parsed ?? {}) as Record<string, unknown>;
  const reviewers = cfg.reviewers;
  const judge = cfg.judge;

  if ("panel" in cfg || "synth" in cfg) {
    throw new Error(`config keys "panel" and "synth" are no longer supported — use "reviewers" and "judge"`);
  }

  // The old per-stage `thinking` block is gone (CFG-030) — reasoning level now lives in each model
  // id as a `@level` suffix. A leftover `thinking` key is a half-migrated config: hard-error with a
  // migration hint rather than silently ignore it (the same "silent reasoning off" footgun the
  // suffix exists to prevent).
  if ("thinking" in cfg) {
    throw new Error(
      `config "thinking" is no longer supported — set the reasoning level per model with a "@level" suffix (e.g. "opencode-go/glm-5.3-flash@high")`,
    );
  }

  if (!Array.isArray(reviewers) || reviewers.length < 2 || !reviewers.every((m) => typeof m === "string" && m.trim() !== "")) {
    throw new Error(`config "reviewers" must be at least 2 non-empty model IDs`);
  }
  if (typeof judge !== "string" || judge.trim() === "") {
    throw new Error(`config "judge" must be a non-empty model ID`);
  }

  const specs = (reviewers as string[]).map((m, i) => parseModelSpec(m, `reviewers[${i}]`));
  const judgeSpec = parseModelSpec(judge, "judge");
  if (judgeSpec.kind === "cli") {
    throw new Error(
      `config judge "${judge}" must be a model — the judge re-questions reviewers through ask_panel, which only an in-process Pi session provides`,
    );
  }

  return { reviewers: specs, judge: judgeSpec, debugLog: parseDebugLog(cfg.debugLog) };
}

/**
 * Resolve the optional `debugLog` flag. Omitted/`null` → `false` (off). A present value
 * must be a boolean; anything else is a config error and throws, consistent with the rest
 * of config validation.
 */
function parseDebugLog(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "boolean") return value;
  throw new Error(`config "debugLog" must be a boolean (got: ${JSON.stringify(value)})`);
}

/** Short tool names of the CLI reviewers in a panel, in panel order. */
export function cliTools(reviewers: readonly ModelSpec[]): AcpTool[] {
  // One tool may back several reviewers on different models; the mode line names it once.
  return [...new Set(reviewers.flatMap((reviewer) => (reviewer.kind === "cli" ? [reviewer.tool] : [])))];
}

/** True when every reviewer of this panel can be reopened later, so none of them is a CLI tool. */
export function isPanelResumable(reviewers: readonly ModelSpec[]): boolean {
  return reviewers.every((reviewer) => reviewer.kind === "model");
}

/**
 * Split a `provider/model@level` config string into a {@link ModelSpec}.
 *
 * The `@level` suffix is REQUIRED (CFG-030): a bare `provider/model` is a config error, not a
 * silent default — forgetting it would quietly run the model with reasoning off. The level after
 * the `@` must be a valid lowercase {@link ThinkingLevel} (`off` is not one). The `provider/model`
 * shape is also checked here as a cheap fail-fast (a typo fails at config-load, not deep inside
 * `resolveModel`, which stays as defense-in-depth). `field` names the offending entry in errors.
 */
function parseModelSpec(raw: string, field: string): ModelSpec {
  const at = raw.lastIndexOf("@");
  if (at === -1) {
    throw new Error(
      `config ${field} "${raw}" must include a reasoning level suffix, e.g. "${raw}@high" (one of: ${VALID_THINKING_LEVELS.join(", ")})`,
    );
  }
  if (at === 0) {
    throw new Error(`config ${field} "${raw}" has an empty model id before the "@level" suffix`);
  }

  const id = raw.slice(0, at);
  const level = raw.slice(at + 1);
  if (!(VALID_THINKING_LEVELS as readonly string[]).includes(level)) {
    throw new Error(
      `config ${field} "${raw}" has an invalid reasoning level "${level}" — must be one of: ${VALID_THINKING_LEVELS.join(", ")}`,
    );
  }

  if (id.startsWith(CLI_PREFIX)) {
    // `cli/<tool>` or `cli/<tool>/<model>`; the model id is the agent's own and may contain "/".
    const rest = id.slice(CLI_PREFIX.length);
    const slash = rest.indexOf("/");
    const tool = slash < 0 ? rest : rest.slice(0, slash);
    if (!isAcpTool(tool)) {
      throw new Error(
        `config ${field} "${raw}" names an unknown CLI tool "${tool}" — supported: ${ACP_TOOLS.join(", ")}`,
      );
    }
    if (slash < 0) return { kind: "cli", id, tool, level: level as ThinkingLevel };

    const model = rest.slice(slash + 1);
    if (model.trim() === "" || model.startsWith("/") || model.endsWith("/")) {
      throw new Error(`config ${field} "${raw}" has a malformed model after "cli/${tool}/" (expected "cli/${tool}/<model>@level")`);
    }
    return { kind: "cli", id, tool, model, level: level as ThinkingLevel };
  }

  // Mirror resolveModel's shape check so a malformed id (missing/edge "/") fails at config-load.
  const slash = id.indexOf("/");
  if (slash < 1 || slash === id.length - 1) {
    throw new Error(`config ${field} "${raw}" has a malformed model id "${id}" (expected "provider/model@level")`);
  }

  return { kind: "model", id, level: level as ThinkingLevel };
}

