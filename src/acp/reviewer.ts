import { spawn, type ChildProcess } from "node:child_process";
import { err, ok, type Result } from "neverthrow";
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { DebugLog } from "../debug-log.ts";
import type { ActivitySink, RoleKey, RunStatus } from "../events.ts";
import type { AgentFailure, LiveReviewer } from "../live-reviewer.ts";
import { ACP_LAUNCH, type AcpTool } from "./agents.ts";
import { JsonRpcPeer, RpcClosedError, RpcTimeoutError } from "./protocol.ts";

/** ACP protocol version this client speaks. */
const PROTOCOL_VERSION = 1;

/**
 * How long the agent may stay silent inside one turn. Every `session/update` and every agent
 * request restarts the clock, so the cap bounds one step (a tool call, a stretch of thinking),
 * not the whole review: a large change legitimately takes many steps.
 */
export const IDLE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Hard ceiling on one turn, however busy the agent is. Rejudge also runs unattended from other
 * agents and scripts, where nobody cancels an agent stuck in a tool loop that keeps the silence
 * clock alive.
 */
export const TURN_LIMIT_MS = 20 * 60 * 1000;

/** Handshake deadline: long enough for a cold CLI, short enough to fail instead of hanging. */
const HANDSHAKE_TIMEOUT_MS = 60 * 1000;

/** Wait after `session/cancel` before killing, so the agent can report `cancelled`. */
const CANCEL_GRACE_MS = 5 * 1000;

/** Wait between SIGTERM and SIGKILL when stopping the whole process group. */
const KILL_GRACE_MS = 3 * 1000;

/** Throttle for streamed text updates, since one event per chunk would flood the renderer. */
const STREAM_UPDATE_MS = 200;

/** How much of the agent's stderr is kept to explain a dead process. */
const STDERR_TAIL_CHARS = 2000;

/** The config-option category each agent uses for reasoning effort, whatever it calls it. */
const THOUGHT_LEVEL_CATEGORY = "thought_level";

/** The config-option category of the agent's model selector. */
const MODEL_CATEGORY = "model";

/**
 * Live child processes, killed synchronously when this process exits. The CLI ends with
 * `process.exit()`, which would otherwise leave each agent's process group running headless.
 */
const LIVE_CHILDREN = new Set<ChildProcess>();
process.once("exit", () => {
  for (const child of LIVE_CHILDREN) {
    killGroup(child, "SIGKILL");
  }
});

export interface AcpReviewerOptions {
  tool: AcpTool;
  /** Working directory the agent's own tools operate in. */
  cwd: string;
  roleKey: RoleKey;
  /** Display/log id, e.g. `cli/claude` or `cli/claude/opus`. */
  modelId: string;
  /** The agent's own model id to select. Absent keeps the agent's default. */
  model?: string;
  /** Reasoning level to request from the agent, when it advertises one. */
  level: ThinkingLevel;
  activitySink?: ActivitySink;
  debugLog?: DebugLog;
  /** Override how the agent is started (tests, and a future custom adapter). */
  launch?: { command: string; args: string[] };
  /** Cap on the agent's silence inside a turn. Defaults to {@link IDLE_TIMEOUT_MS}. */
  idleTimeoutMs?: number;
  /** Ceiling on one whole turn. Defaults to {@link TURN_LIMIT_MS}. */
  turnLimitMs?: number;
  /** Load this saved ACP session instead of opening a new one, to continue an earlier run. */
  resumeSessionId?: string;
  /** The run opted into full tools, so a standing permission grant is what it asked for. */
  fullTools?: boolean;
  /** Cancels a turn and the startup handshake, so an aborted run stops starting agents. */
  signal?: AbortSignal;
}

interface ConfigOption {
  id?: unknown;
  category?: unknown;
  /** Flat entries carry `value`; a grouped entry carries its own `options`. */
  options?: { value?: unknown; options?: { value?: unknown }[] }[];
}

interface PermissionOption {
  optionId?: unknown;
  kind?: unknown;
}

interface SessionUpdate {
  sessionUpdate?: unknown;
  toolCallId?: unknown;
  title?: unknown;
  kind?: unknown;
  name?: unknown;
  status?: unknown;
  content?: { type?: unknown; text?: unknown };
}

/** One tool step the agent reported and the progress row is currently showing. */
interface OpenTool {
  id: string;
  name: string;
  detail?: string;
  startedAt: number;
}

/** The last stderr the agent wrote. Shared by `open` and the reviewer it creates. */
interface StderrTail {
  text: string;
}

/** One streamed thinking/writing step. */
interface OpenStream {
  name: string;
  startedAt: number;
  updatedAt: number;
}

/**
 * One reviewer running as an external agent over ACP.
 *
 * The instance holds what only a live agent has: its child process, the ACP session, the answer
 * text of the current turn, and the single tool and text steps the progress model can show.
 * The reviewer keeps its own tools, so Rejudge grants nothing and the safety line names it
 * separately. Tool steps and answer text arrive as `session/update` notifications, which is
 * also why there is no per-CLI output parsing.
 */
export class AcpReviewer implements LiveReviewer {
  readonly #child: ChildProcess;
  readonly #peer: JsonRpcPeer;
  readonly #sessionId: string;
  readonly #options: AcpReviewerOptions;
  readonly #stderr: StderrTail;
  #text = "";
  #aborted = false;
  #disposed = false;
  /** True only while a turn runs, so a session replay that trails the load is never an answer. */
  #inTurn = false;
  #openTool: OpenTool | undefined;
  #stream: OpenStream | undefined;
  /** Pending grace timer between `session/cancel` and the kill. */
  #cancelTimer: NodeJS.Timeout | undefined;

  private constructor(
    child: ChildProcess,
    peer: JsonRpcPeer,
    sessionId: string,
    options: AcpReviewerOptions,
    stderr: StderrTail,
  ) {
    this.#child = child;
    this.#peer = peer;
    this.#sessionId = sessionId;
    this.#options = options;
    this.#stderr = stderr;
  }

  /** The agent's ID for this conversation, which a later process passes to `resumeSessionId`. */
  get sessionId(): string {
    return this.#sessionId;
  }

  /**
   * Start the tool's ACP server and open one session in `cwd`. Startup failures (a missing
   * login, a broken adapter, a crashed handshake) are `retryable` only when the process itself
   * died or ran past the handshake deadline.
   */
  static async open(options: AcpReviewerOptions): Promise<Result<AcpReviewer, AgentFailure>> {
    const launch = options.launch ?? ACP_LAUNCH[options.tool];
    const child = spawn(launch.command, launch.args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      // Own process group so a cancel takes the adapter's children down with it.
      detached: process.platform !== "win32",
      env: childEnv(),
      windowsHide: true,
    });
    LIVE_CHILDREN.add(child);

    const abortHandshake = (): void => killGroup(child, "SIGKILL");
    options.signal?.addEventListener("abort", abortHandshake, { once: true });

    // The peer exists before the reviewer does, so it routes to a reviewer that open() fills in.
    let reviewer: AcpReviewer | undefined;
    const peer = new JsonRpcPeer(child, {
      onNotification: (method, params) => {
        if (reviewer) {
          reviewer.#onNotification(method, params);
          return;
        }

        // A load replays the whole saved conversation before it answers, and a long one must not
        // run into the handshake deadline while the agent is still sending it. The replay itself
        // is dropped: it is neither progress nor the answer. A fresh start keeps its fixed deadline.
        if (options.resumeSessionId !== undefined && method === "session/update") {
          peer.restartDeadlines();
        }
      },
      onRequest: (method, params) => {
        if (!reviewer) throw new Error("no requests are expected during the handshake");
        return reviewer.#onRequest(method, params);
      },
      log: options.debugLog ? (record) => options.debugLog?.write(record) : undefined,
    });

    // Always drained: an unread stderr pipe eventually blocks the agent's own writes. Only the
    // tail is kept, because it is where a dying agent says why (a missing login, a crash).
    const stderr: StderrTail = { text: "" };
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr.text = (stderr.text + chunk).slice(-STDERR_TAIL_CHARS);
    });
    child.once("exit", () => LIVE_CHILDREN.delete(child));
    // A write into an agent that already died fails the write, not the run.
    child.stdin?.on("error", () => {});

    try {
      const agent = await peer.request<{ agentCapabilities?: { loadSession?: unknown } }>(
        "initialize",
        {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        },
        HANDSHAKE_TIMEOUT_MS,
      );

      const saved = options.resumeSessionId;
      if (saved !== undefined && agent?.agentCapabilities?.loadSession !== true) {
        throw new Error("the agent does not support loading a saved session");
      }

      const session = await peer.request<{ sessionId?: unknown; configOptions?: ConfigOption[] }>(
        saved === undefined ? "session/new" : "session/load",
        saved === undefined
          ? { cwd: options.cwd, mcpServers: [] }
          : { sessionId: saved, cwd: options.cwd, mcpServers: [] },
        HANDSHAKE_TIMEOUT_MS,
      );

      // A load answers without an id; the conversation keeps the one that was asked for.
      const sessionId = saved ?? session?.sessionId;
      if (typeof sessionId !== "string" || sessionId === "") {
        throw new Error("agent returned no session id");
      }

      options.signal?.throwIfAborted();
      // Model first: an agent may offer different effort levels per model.
      const configOptions = await applyModel(peer, sessionId, session?.configOptions, options);
      // Awaited so the first prompt cannot overtake the level it is supposed to run at.
      await applyEffort(peer, sessionId, configOptions, options);

      options.signal?.throwIfAborted();
      reviewer = new AcpReviewer(child, peer, sessionId, options, stderr);
      return ok(reviewer);
    } catch (error) {
      killGroup(child, "SIGKILL");
      LIVE_CHILDREN.delete(child);

      // The agent started fine; the config asked for a model it does not have.
      if (error instanceof ModelNotOfferedError) {
        return err({ model: options.modelId, error: error.message, aborted: false, retryable: false });
      }

      // The abort listener killed the agent, so the error reads as a dead process. It is the
      // user's cancel, not a fault of the tool.
      if (options.signal?.aborted) {
        return err({ model: options.modelId, error: "cancelled", aborted: true });
      }
      return err(openFailure(options, error, stderr));
    } finally {
      options.signal?.removeEventListener("abort", abortHandshake);
    }
  }

  get aborted(): boolean {
    return this.#aborted;
  }

  /** One turn in this conversation. Never throws; a dead agent fails the turn, not the run. */
  async prompt(text: string, signal?: AbortSignal): Promise<Result<string, AgentFailure>> {
    const { modelId, roleKey } = this.#options;
    const sink = this.#options.activitySink;
    const fail = (error: string, extra: Partial<AgentFailure> = {}): Result<string, AgentFailure> =>
      err({ model: modelId, error, aborted: false, ...extra });

    if (this.#disposed) return fail("agent process is gone");
    if (signal?.aborted || this.#aborted) return fail("cancelled before the turn", { aborted: true });

    const startedAt = Date.now();
    const idleTimeoutMs = this.#options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
    const turnLimitMs = this.#options.turnLimitMs ?? TURN_LIMIT_MS;
    let status: RunStatus = "error";
    let overLimit = false;

    // Killing the agent closes the peer, which rejects the pending prompt below.
    const limitTimer = setTimeout(() => {
      overLimit = true;
      killGroup(this.#child, "SIGKILL");
    }, turnLimitMs);
    limitTimer.unref?.();

    let endError: string | undefined;

    const onAbort = (): void => {
      this.#aborted = true;
      this.#peer.notify("session/cancel", { sessionId: this.#sessionId });
      // The agent must answer the pending prompt with `cancelled`; only a silent one gets killed.
      this.#cancelTimer = setTimeout(() => killGroup(this.#child, "SIGTERM"), CANCEL_GRACE_MS);
      this.#cancelTimer.unref?.();
    };

    this.#text = "";
    this.#inTurn = true;
    sink?.({ kind: "model_start", t: startedAt, roleKey, model: modelId, role: "reviewer" });
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const result = await this.#peer.request<{ stopReason?: unknown }>(
        "session/prompt",
        { sessionId: this.#sessionId, prompt: [{ type: "text", text }] },
        idleTimeoutMs,
      );

      const outcome = this.#turnOutcome(result.stopReason);
      if (outcome.isErr()) {
        endError = outcome.error.error;
        if (outcome.error.retryable) {
          killGroup(this.#child, "SIGKILL");
        }
        return outcome;
      }

      status = "done";
      return ok(outcome.value);
    } catch (error) {
      // A cancel the agent ignored ends as a killed process; that is the user's abort, not a fault.
      const cancelled = this.#aborted || Boolean(signal?.aborted);
      let failure: AgentFailure;
      if (cancelled) {
        failure = { model: modelId, error: "cancelled", aborted: true };
      } else if (overLimit) {
        // Not retried: an agent that worked through the whole limit would spend it again.
        const minutes = Math.round(turnLimitMs / 60_000);
        failure = { model: modelId, error: `turn ran past the ${minutes}m limit`, aborted: false, retryable: false };
      } else {
        failure = turnFailure(modelId, error, this.#stderr, idleTimeoutMs);
      }

      endError = failure.error;
      if (failure.retryable) {
        killGroup(this.#child, "SIGKILL");
      }
      return err(failure);
    } finally {
      this.#inTurn = false;
      clearTimeout(limitTimer);
      signal?.removeEventListener("abort", onAbort);
      this.#clearCancelTimer();
      this.#endStream();
      this.#endOpenTool();
      const endedAt = Date.now();
      sink?.({
        kind: "model_end",
        t: endedAt,
        roleKey,
        model: modelId,
        role: "reviewer",
        status: this.#aborted ? "cancelled" : status,
        durationMs: endedAt - startedAt,
        ...(endError ? { error: endError } : {}),
      });
    }
  }

  /** Release the agent. Idempotent — the CLI disposes the panel on several paths. */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#peer.close("reviewer disposed");
    this.#clearCancelTimer();

    const exited = new Promise<void>((resolve) => {
      if (this.#child.exitCode !== null || this.#child.signalCode !== null) {
        resolve();
        return;
      }
      this.#child.once("exit", () => resolve());
    });

    if (this.#child.exitCode === null && this.#child.signalCode === null) {
      killGroup(this.#child, "SIGTERM");
    }
    const hard = setTimeout(() => killGroup(this.#child, "SIGKILL"), KILL_GRACE_MS);
    hard.unref?.();

    await exited;
    clearTimeout(hard);
    LIVE_CHILDREN.delete(this.#child);
  }

  /** Send one progress event with this reviewer's fixed identity. */
  #emit(
    activity: string,
    phase: "start" | "update" | "end",
    extra: { detail?: string; durationMs?: number; aborted?: boolean; t?: number } = {},
  ): void {
    const sink = this.#options.activitySink;
    if (!sink) return;

    sink({
      kind: "activity",
      t: extra.t ?? Date.now(),
      roleKey: this.#options.roleKey,
      model: this.#options.modelId,
      activity,
      ...(extra.detail ? { detail: extra.detail } : {}),
      phase,
      ...(extra.durationMs !== undefined ? { durationMs: extra.durationMs } : {}),
      ...(extra.aborted ? { aborted: true } : {}),
    });
  }

  /** Map one `session/update` notification onto the progress row and the turn's answer text. */
  #onNotification(method: string, params: unknown): void {
    if (method !== "session/update" || !this.#inTurn) return;
    const update = (params as { update?: SessionUpdate } | undefined)?.update;
    if (!update) return;

    switch (update.sessionUpdate) {
      case "tool_call":
        this.#markWork();
        this.#onToolCall(update);
        return;
      case "tool_call_update":
        this.#markWork();
        this.#onToolCallUpdate(update);
        return;
      case "agent_thought_chunk":
      case "agent_message_chunk":
        this.#markWork();
        this.#onTextChunk(update);
        return;
      default:
        // usage, available commands, plan, and mode/model changes do not belong on a panel row,
        // and they are not work: they must not keep a silent agent alive.
        return;
    }
  }

  /**
   * The agent did real work, so the silence clock starts over. Not after a cancel: an agent that
   * ignores it must run into the deadline instead of extending it.
   */
  #markWork(): void {
    if (this.#aborted) return;
    this.#peer.restartDeadlines();
  }

  #onToolCall(update: SessionUpdate): void {
    this.#endStream();
    // The answer is what the agent says after its last tool call, not its running commentary.
    this.#text = "";

    if (isFinished(update)) return;
    this.#openToolStep(idOf(update), update);
  }

  #onToolCallUpdate(update: SessionUpdate): void {
    const id = idOf(update);
    const finished = isFinished(update);

    // An update may arrive without its `tool_call`; the step then opens from the update itself.
    if (!this.#openTool) {
      if (!finished) {
        this.#openToolStep(id, update);
      }
      return;
    }

    if (finished) {
      this.#endOpenTool();
      return;
    }

    // A different live call takes over the one row the progress model can show.
    if (id !== "" && id !== this.#openTool.id) {
      this.#openToolStep(id, update);
      return;
    }

    const detail = detailOf(update);
    if (!detail) return;

    this.#openTool.detail = detail;
    this.#emit(this.#openTool.name, "update", { detail });
  }

  #onTextChunk(update: SessionUpdate): void {
    const chunk = update.content;
    if (chunk?.type !== "text" || typeof chunk.text !== "string") return;

    const writing = update.sessionUpdate === "agent_message_chunk";
    if (writing) {
      this.#text += chunk.text;
    }
    this.#pushStream(writing ? "writing" : "thinking", chunk.text);
  }

  #openToolStep(id: string, update: SessionUpdate): void {
    this.#endOpenTool();

    const detail = detailOf(update);
    const startedAt = Date.now();
    this.#openTool = { id, name: toolLabel(update), detail, startedAt };
    this.#emit(this.#openTool.name, "start", { detail, t: startedAt });
  }

  #endOpenTool(): void {
    const open = this.#openTool;
    if (!open) return;

    this.#openTool = undefined;
    const now = Date.now();
    this.#emit(open.name, "end", {
      detail: open.detail,
      durationMs: now - open.startedAt,
      aborted: this.#aborted,
    });
  }

  /** Show streamed text as one open step, throttled like the Pi path. */
  #pushStream(name: string, detail: string): void {
    const now = Date.now();
    const stream = this.#stream;

    if (!stream || stream.name !== name) {
      this.#endStream();
      this.#stream = { name, startedAt: now, updatedAt: now };
      this.#emit(name, "start", { detail, t: now });
      return;
    }

    if (now - stream.updatedAt < STREAM_UPDATE_MS) return;

    stream.updatedAt = now;
    this.#emit(name, "update", { detail });
  }

  #endStream(): void {
    const stream = this.#stream;
    if (!stream) return;

    this.#stream = undefined;
    this.#emit(stream.name, "end", {
      durationMs: Date.now() - stream.startedAt,
      aborted: this.#aborted,
    });
  }

  /** Answer the agent's own requests. Permissions only — no filesystem or terminal was offered. */
  #onRequest(method: string, params: unknown): unknown {
    if (method !== "session/request_permission") {
      throw new Error(`unsupported client method ${method}`);
    }
    this.#markWork();

    const request = params as { options?: PermissionOption[] } | undefined;
    const options = request?.options ?? [];
    const once = options.find((option) => option.kind === "allow_once");
    const always = options.find((option) => option.kind === "allow_always");
    // Full-tools runs ask for the standing grant; read-only runs approve one action at a time.
    const [first, second] = this.#options.fullTools ? [always, once] : [once, always];
    const chosen = first ?? second ?? allowById(options);

    if (this.#aborted || typeof chosen?.optionId !== "string") {
      return { outcome: { outcome: "cancelled" } };
    }
    return { outcome: { outcome: "selected", optionId: chosen.optionId } };
  }

  /** Map the agent's stop reason onto a finished answer or a named failure. */
  #turnOutcome(stopReason: unknown): Result<string, AgentFailure> {
    const { modelId } = this.#options;
    const reason = typeof stopReason === "string" ? stopReason : "unknown";

    if (reason === "end_turn") {
      const text = this.#text.trim();
      if (text === "") {
        return err({ model: modelId, error: "returned empty text", aborted: false });
      }
      return ok(text);
    }

    if (reason === "cancelled") {
      return err({ model: modelId, error: "cancelled", aborted: true });
    }

    if (reason === "refusal") {
      return err({ model: modelId, error: "agent refused the request", aborted: false });
    }

    if (reason === "max_tokens" || reason === "max_turn_requests") {
      return err({ model: modelId, error: `agent hit its limit (${reason})`, aborted: false });
    }

    return err({ model: modelId, error: `agent stopped with "${reason}"`, aborted: false });
  }

  #clearCancelTimer(): void {
    if (!this.#cancelTimer) return;
    clearTimeout(this.#cancelTimer);
    this.#cancelTimer = undefined;
  }
}

/** Signal the agent's whole process group — the adapter itself spawns its CLI as a child. */
function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;

  try {
    // A negative pid targets the group created by `detached: true`. Not available on Windows.
    process.kill(-child.pid, signal);
    return;
  } catch {
    // No group to signal — fall back to the adapter process itself.
  }

  try {
    child.kill(signal);
  } catch {
    // Already gone.
  }
}

/** Env for an agent child: drop the markers that tell a CLI it already runs inside itself. */
function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.CLAUDE_CODE_SSE_PORT;
  return env;
}

/**
 * Select the configured model and return the agent's config options after the switch. Unlike the
 * effort level this is strict: a review on a model nobody asked for must fail, not pass quietly.
 */
async function applyModel(
  peer: JsonRpcPeer,
  sessionId: string,
  configOptions: ConfigOption[] | undefined,
  options: AcpReviewerOptions,
): Promise<ConfigOption[] | undefined> {
  if (options.model === undefined) return configOptions;

  const knob = (configOptions ?? []).find((option) => option.category === MODEL_CATEGORY);
  if (typeof knob?.id !== "string") {
    throw new ModelNotOfferedError(`${options.tool} has no model setting, so "${options.model}" cannot be selected`);
  }

  const offered = optionValues(knob);
  if (!offered.includes(options.model)) {
    throw new ModelNotOfferedError(
      `${options.tool} does not offer model "${options.model}" — available: ${offered.join(", ") || "none"}`,
    );
  }

  const requested = { sessionId, configId: knob.id, value: options.model };
  const updated = await peer.request<{ configOptions?: ConfigOption[] }>(
    "session/set_config_option",
    requested,
    HANDSHAKE_TIMEOUT_MS,
  );

  // The response lists every option again; an agent that omits it keeps the earlier list.
  return Array.isArray(updated?.configOptions) && updated.configOptions.length > 0
    ? updated.configOptions
    : configOptions;
}

/** The config named a model the agent does not list. A config error, not a failed start. */
class ModelNotOfferedError extends Error {}

/** The string values one select option offers. A list may be flat or grouped under headers. */
function optionValues(knob: ConfigOption): string[] {
  const entries = (knob.options ?? []).flatMap((entry) => entry.options ?? [entry]);
  return entries.map((entry) => entry.value).filter((value): value is string => typeof value === "string");
}

/** Ask for the configured reasoning level when the agent advertises that knob. */
async function applyEffort(
  peer: JsonRpcPeer,
  sessionId: string,
  configOptions: ConfigOption[] | undefined,
  options: AcpReviewerOptions,
): Promise<void> {
  const knob = (configOptions ?? []).find((option) => option.category === THOUGHT_LEVEL_CATEGORY);
  if (typeof knob?.id !== "string" || !optionValues(knob).includes(options.level)) return;

  // Best effort: an agent that rejects the call still reviews, at its own default level.
  const requested = { sessionId, configId: knob.id, value: options.level };
  try {
    await peer.request("session/set_config_option", requested, HANDSHAKE_TIMEOUT_MS);
  } catch (error) {
    options.debugLog?.write({
      t: Date.now(),
      kind: "acp_effort_rejected",
      roleKey: options.roleKey,
      level: options.level,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Last-resort permission choice: any option whose id reads as an allow. */
function allowById(options: PermissionOption[]): PermissionOption | undefined {
  return options.find((option) => /allow/i.test(String(option.optionId)));
}

function isFinished(update: SessionUpdate): boolean {
  const status = typeof update.status === "string" ? update.status : undefined;
  return status === "completed" || status === "failed";
}

function idOf(update: SessionUpdate): string {
  return typeof update.toolCallId === "string" ? update.toolCallId : "";
}

/** A short display name for one tool step: the CLI's own kind, else its tool name. */
function toolLabel(update: SessionUpdate): string {
  const kind = typeof update.kind === "string" ? update.kind : undefined;
  const name = typeof update.name === "string" ? update.name : undefined;
  return (kind ?? name ?? "tool").toLowerCase().slice(0, 24);
}

/** The step's human-readable subject: the title the agent gave it. */
function detailOf(update: SessionUpdate): string | undefined {
  return typeof update.title === "string" && update.title !== "" ? update.title : undefined;
}

/**
 * The failure text, with the agent's last stderr lines when its process died. Best effort: the
 * exit can be seen before the last stderr chunk is read.
 */
function describe(cause: unknown, stderr: StderrTail): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (!(cause instanceof RpcClosedError)) return message;

  return withStderr(message, stderr);
}

/** Append the agent's last stderr lines, when it wrote any. */
function withStderr(message: string, stderr: StderrTail): string {
  const tail = stderr.text.trim();
  return tail === "" ? message : `${message} — stderr: ${tail}`;
}

/**
 * A failed handshake. Only a stuck startup is worth a second attempt: an agent that exits while
 * starting (a missing login, a broken install) exits the same way again.
 */
function openFailure(options: AcpReviewerOptions, cause: unknown, stderr: StderrTail): AgentFailure {
  // A saved session the agent no longer has would answer the same way again, so a load is not retried.
  if (options.resumeSessionId !== undefined) {
    const reason = `could not load the saved ${options.tool} session over ACP: ${describe(cause, stderr)}`;
    return { model: options.modelId, error: reason, aborted: false, retryable: false };
  }

  const reason = `could not start ${options.tool} over ACP: ${describe(cause, stderr)}`;
  return { model: options.modelId, error: reason, aborted: false, retryable: cause instanceof RpcTimeoutError };
}

/** A failed turn. A lost or silent process is worth one fresh attempt. */
function turnFailure(modelId: string, cause: unknown, stderr: StderrTail, idleTimeoutMs: number): AgentFailure {
  if (cause instanceof RpcTimeoutError) {
    // A silent agent may be waiting on a login prompt or printing an API error to stderr.
    const error = withStderr(`no activity from the agent for ${Math.round(idleTimeoutMs / 1000)}s`, stderr);
    return { model: modelId, error, aborted: false, retryable: true };
  }

  const retryable = cause instanceof RpcClosedError;
  return { model: modelId, error: describe(cause, stderr), aborted: false, retryable };
}
