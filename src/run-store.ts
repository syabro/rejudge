import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { CLI_PREFIX, VALID_THINKING_LEVELS } from "./config.ts";
import { JUDGE_ROLE_KEY, panelRoleKey, type RoleKey } from "./events.ts";

/**
 * SYN-029 run store. A persisted review run lives in the OS temp dir so a later, separate
 * invocation can resume the same reviewer and judge sessions. The session
 * JSONL is written and restored by the SDK's SessionManager; this module owns only the
 * run-level grouping the SDK doesn't know about: the runId, the per-run directory, a small
 * manifest (which role and model own each file, plus the run's config), and TTL garbage collection.
 *
 * Everything here is best-effort — a persistence failure must never break a live run, so the
 * writes swallow their errors. Temp by design: runs are ephemeral, GC'd after {@link RUN_TTL_MS},
 * and the OS clears /tmp on its own. The host's `/resume` list (which scans
 * `~/.pi/agent/sessions/<encoded-cwd>/`) never sees these — different directory entirely.
 */

/** How long a run stays resumable. After this it's GC'd. */
export const RUN_TTL_MS = 24 * 60 * 60 * 1000; // 24h — SYN-029.

/** A runId: an ISO timestamp with `:`/`.` turned into `-` (see newRunId), then `-<rand>`. The
 *  shape is exact (`YYYY-MM-DDTHH-MM-SS-mmmZ-rand`) so GC only ever rm's our own run dirs. */
const RUN_ID_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-z0-9]{1,8}$/;

const MANIFEST = "manifest.json";

export interface RunSessionRef {
  /** Stable internal address for this session. */
  roleKey: RoleKey;
  /** The bare `provider/model` id, or `cli/<tool>` for an external agent, this session ran on. */
  modelId: string;
  /** Reasoning level the session ran at — re-applied on resume (CFG-030). */
  level: ThinkingLevel;
  /** A `cli` session lives in the agent's own store and is loaded again by `sessionId`. */
  kind: "model" | "cli";
  /** Absolute path to the session JSONL the SDK wrote. Empty for a CLI reviewer. */
  file: string;
  /** The agent's ACP session ID. Present for a CLI reviewer only. */
  sessionId?: string;
}

/** Current manifest format version. Version 6 adds the ACP session ID of each CLI reviewer. */
const MANIFEST_VERSION = 6;

export interface RunManifest {
  /** Format version, so incompatible ephemeral runs fail closed instead of resuming incorrectly. */
  version: typeof MANIFEST_VERSION;
  runId: string;
  /** Resolved cwd the run operated in — the resume guard (must match the resuming cwd). */
  cwd: string;
  createdAt: string;
  conversationId?: string;
  title?: string;
  originalQuestion?: string;
  lastRequestAt?: string;
  /** Whether the run used the full (write) tool set — re-applied on resume, never widened. */
  fullTools: boolean;
  reviewers: RunSessionRef[];
  judge: RunSessionRef;
}

export interface RunHistoryEntry {
  runId: string;
  conversationId: string | null;
  title: string | null;
  originalQuestion: string | null;
  questionLength: number;
  questionTruncated: boolean;
  lastRequestAt: string | null;
}

export interface RunHistory {
  reason: "conversation" | "conversation_id_missing" | "conversation_not_found";
  cwd: string;
  conversationId: string | null;
  message: string;
  warning?: string;
  total: number;
  runs: RunHistoryEntry[];
}

/** Read saved runs without loading model config, starting sessions, or changing ownership. */
export function listRunHistory(cwd: string, conversationId?: string): RunHistory {
  cwd = resolve(cwd);
  const caller = conversationId?.trim() || null;
  let names: string[] = [];
  try {
    names = readdirSync(runsRoot());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const entries: RunHistoryEntry[] = [];
  for (const name of names) {
    if (!RUN_ID_RE.test(name)) continue;
    const manifest = readManifest(name);
    if (!manifest || manifest.runId !== name || resolve(manifest.cwd) !== cwd) continue;
    // A CLI reviewer has nothing on disk; only persisted sessions decide whether a run's files survived.
    const files = [manifest.judge.file, ...manifest.reviewers.filter((r) => r.kind === "model").map((r) => r.file)];
    if (files.some((file) => !file || !existsSync(file))) continue;

    // Optional history fields never decide whether the original sessions can be resumed.
    const question = historyText(manifest.originalQuestion);
    entries.push({
      runId: name,
      conversationId: historyText(manifest.conversationId)?.trim() || null,
      title: historyText(manifest.title)?.slice(0, 160) ?? null,
      originalQuestion: question?.slice(0, 2000) ?? null,
      questionLength: question?.length ?? 0,
      questionTruncated: (question?.length ?? 0) > 2000,
      lastRequestAt: historyDate(manifest.lastRequestAt) ?? historyDate(manifest.createdAt),
    });
  }
  entries.sort((a, b) => (b.lastRequestAt ?? "").localeCompare(a.lastRequestAt ?? "") || b.runId.localeCompare(a.runId));

  const matches = caller ? entries.filter((entry) => entry.conversationId === caller) : [];
  const reason = !caller ? "conversation_id_missing" : matches.length ? "conversation" : "conversation_not_found";
  const selected = reason === "conversation" ? matches : entries;
  const introduction = reason === "conversation"
    ? "Found runs for the current conversation."
    : reason === "conversation_id_missing"
      ? "No conversation ID was supplied. Showing recent runs from the current working directory."
      : "No runs found for the current conversation. Showing recent runs from the current working directory.";
  return {
    reason, cwd, conversationId: caller,
    message: `${introduction} Showing ${Math.min(5, selected.length)} of ${selected.length}, newest successful request first. Question previews are limited to 2000 characters; full questions remain in the saved manifests.`,
    ...(reason === "conversation" ? {} : {
      warning: "Strongly discouraged: continuing a run from another conversation can mix unrelated context. These records are for discovery, not automatic reuse. A missing conversation ID does not establish ownership.",
    }),
    total: selected.length,
    runs: selected.slice(0, 5),
  };
}

/** Short tool names of the CLI reviewers recorded in a saved run, in panel order. */
export function cliToolsOfManifest(reviewers: readonly RunSessionRef[]): string[] {
  const tools = reviewers
    .filter((reviewer) => reviewer.kind === "cli")
    .map((reviewer) => reviewer.modelId.slice(CLI_PREFIX.length).split("/")[0]);

  return [...new Set(tools)];
}

/** Root for all persisted runs, e.g. `/tmp/rejudge/runs`. */
export function runsRoot(): string {
  return join(tmpdir(), "rejudge", "runs");
}

/** The directory for one run. The SDK writes each session's JSONL into here. */
export function runDir(runId: string): string {
  return join(runsRoot(), runId);
}

/**
 * A sortable, unique runId: an ISO timestamp (`:`/`.` → `-`) plus a short random tail — the
 * same scheme {@link createDebugLog} uses, so a run's sessions and its debug log can share an id.
 */
export function newRunId(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const rand = Math.random().toString(36).slice(2, 8);
  return `${stamp}-${rand}`;
}

/** Write the manifest as the LAST step of a run — its presence marks the run complete/resumable. */
export function writeManifest(manifest: RunManifest): void {
  try {
    const dir = runDir(manifest.runId);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, MANIFEST);
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(manifest, null, 2));
    renameSync(tmp, path); // atomic commit — a reader never sees a half-written manifest.
  } catch {
    // Best-effort: a manifest write failure just means this run won't be resumable.
  }
}

/** True if x has the shape of a {@link RunSessionRef}, including a valid reasoning level. */
function isSessionRef(x: unknown): x is RunSessionRef {
  const ref = x as RunSessionRef;
  return (
    typeof x === "object" &&
    x !== null &&
    typeof ref.roleKey === "string" &&
    typeof ref.modelId === "string" &&
    typeof ref.file === "string" &&
    (ref.kind === "model" || (ref.kind === "cli" && typeof ref.sessionId === "string" && ref.sessionId !== "")) &&
    typeof ref.level === "string" &&
    (VALID_THINKING_LEVELS as readonly string[]).includes(ref.level)
  );
}

/**
 * Read a run's manifest, or undefined if missing / unreadable / malformed. Validates EVERY field
 * the resume path then uses unguarded (version, cwd, fullTools, reviewer/judge refs and levels)
 * — a malformed or older manifest must read as "no such run", never let resume use stale role data.
 * Runs are ephemeral, so incompatible versions simply read as expired.
 */
export function readManifest(runId: string): RunManifest | undefined {
  try {
    const m = JSON.parse(readFileSync(join(runDir(runId), MANIFEST), "utf8")) as RunManifest;
    const valid =
      m &&
      m.version === MANIFEST_VERSION &&
      typeof m.runId === "string" &&
      typeof m.cwd === "string" &&
      typeof m.fullTools === "boolean" &&
      Array.isArray(m.reviewers) &&
      m.reviewers.every(
        (reviewer, index) => isSessionRef(reviewer) && reviewer.roleKey === panelRoleKey(index),
      ) &&
      isSessionRef(m.judge) &&
      m.judge.roleKey === JUDGE_ROLE_KEY;
    return valid ? m : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Delete run dirs whose last activity is older than ttlMs. Cheap — one statSync per dir (the dir
 * mtime), no content reads. Only touches dirs whose name matches the runId pattern, so anything
 * else under the temp root is left alone (also reaps a crashed run that never wrote a manifest).
 * Best-effort: a concurrent GC racing to rm the same dir just hits ENOENT, which is swallowed.
 */
export function gcExpired(now: number, ttlMs: number = RUN_TTL_MS): void {
  let entries: string[];
  try {
    entries = readdirSync(runsRoot());
  } catch {
    return; // root doesn't exist yet — nothing to GC.
  }
  for (const name of entries) {
    if (!RUN_ID_RE.test(name)) continue;
    try {
      const dir = join(runsRoot(), name);
      if (now - statSync(dir).mtimeMs > ttlMs) {
        rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // A vanished dir or a permission hiccup must not break the run.
    }
  }
}

function historyText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function historyDate(value: unknown): string | null {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}
