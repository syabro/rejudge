import type { ChildProcess } from "node:child_process";

/**
 * ACP wire transport using newline-delimited JSON-RPC 2.0 over child stdio, the only framing the
 * protocol has. Holds one agent's stdout buffer and in-flight requests, so each instance belongs
 * to one process.
 *
 * Requests always have a deadline. Non-JSON-RPC lines (all three CLIs print logs) are skipped
 * instead of killing the stream.
 */

/** Cap on one unparsed stdout line, so a runaway agent cannot grow an unbounded buffer. */
const MAX_LINE_CHARS = 8 * 1024 * 1024;

/** JSON-RPC error code for a method this client does not implement. */
const JSONRPC_METHOD_NOT_FOUND = -32601;

/** A request that ran past its deadline. Retryable on a fresh attempt. */
export class RpcTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`${method} timed out after ${Math.round(timeoutMs / 1000)}s`);
    this.name = "RpcTimeoutError";
  }
}

/** The agent process ended while requests were in flight. Retryable. */
export class RpcClosedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "RpcClosedError";
  }
}

interface PendingRequest {
  method: string;
  settle(value: unknown): void;
  fail(error: Error): void;
  timer: NodeJS.Timeout;
  /** Start this request's deadline again from zero. */
  arm(): NodeJS.Timeout;
}

export interface PeerHandlers {
  /** Notification: a message without an id. */
  onNotification?(method: string, params: unknown): void;
  /** An agent request. The returned value becomes its JSON-RPC result. */
  onRequest?(method: string, params: unknown): unknown | Promise<unknown>;
  /** Best-effort record of the wire traffic for the per-run debug log. */
  log?(record: Record<string, unknown>): void;
}

export class JsonRpcPeer {
  readonly #child: ChildProcess;
  readonly #handlers: PeerHandlers;
  readonly #pending = new Map<number, PendingRequest>();
  #buffer = "";
  #nextId = 1;
  #closed: string | undefined;

  constructor(child: ChildProcess, handlers: PeerHandlers) {
    this.#child = child;
    this.#handlers = handlers;

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.#receive(chunk));

    child.on("exit", (code, signal) => {
      const status = signal ?? code ?? "no status";
      this.close(`agent process exited (${status})`);
    });
    child.on("error", (error) => this.close(`agent process failed: ${error.message}`));
  }

  /** Send a request and wait for its result, or fail on an RPC error, deadline, or dead agent. */
  request<T>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    if (this.#closed) return Promise.reject(new RpcClosedError(this.#closed));

    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const arm = (): NodeJS.Timeout => {
        const timer = setTimeout(() => {
          this.#pending.delete(id);
          reject(new RpcTimeoutError(method, timeoutMs));
        }, timeoutMs);
        timer.unref?.();
        return timer;
      };

      this.#pending.set(id, {
        method,
        settle: resolve as (value: unknown) => void,
        fail: reject,
        timer: arm(),
        arm,
      });
      this.#send({ jsonrpc: "2.0", id, method, params });
    });
  }

  /**
   * Start the deadline of every in-flight request again. The caller uses it when the agent shows
   * progress, so a deadline bounds one step of work instead of the whole request.
   */
  restartDeadlines(): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.timer = pending.arm();
    }
  }

  /** Send a notification without waiting. A dead agent drops it. */
  notify(method: string, params: unknown): void {
    this.#send({ jsonrpc: "2.0", method, params });
  }

  /** Stop accepting work and fail every in-flight request. Idempotent. */
  close(reason: string): void {
    if (this.#closed) return;

    this.#closed = reason;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.fail(new RpcClosedError(`${pending.method}: ${reason}`));
    }
    this.#pending.clear();
  }

  #send(message: Record<string, unknown>): void {
    const stdin = this.#child.stdin;
    if (!stdin || stdin.destroyed) {
      this.close("agent stdin is closed");
      return;
    }

    const body = JSON.stringify(message);
    this.#handlers.log?.({
      direction: "out",
      kind: "rpc",
      method: message.method ?? `response:${String(message.id)}`,
      chars: body.length,
    });
    stdin.write(`${body}\n`);
  }

  #receive(chunk: string): void {
    this.#buffer += chunk;

    let newline = this.#buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line) {
        this.#receiveLine(line);
      }
      newline = this.#buffer.indexOf("\n");
    }

    if (this.#buffer.length <= MAX_LINE_CHARS) return;

    // An unterminated frame this large means the stream is broken. Drop it and say so.
    this.#handlers.log?.({ kind: "rpc_frame_too_large", chars: this.#buffer.length });
    this.#buffer = "";
  }

  #receiveLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Every agent logs its own lines to stdout sometimes. Not ours — skip it.
      this.#handlers.log?.({ kind: "rpc_noise", chars: line.length });
      return;
    }

    // `null` parses fine and is not JSON-RPC; a stray `console.log(null)` must not kill the run.
    if (typeof parsed !== "object" || parsed === null) return;

    const message = parsed as Record<string, unknown>;
    const id = typeof message.id === "number" || typeof message.id === "string" ? message.id : undefined;
    const method = typeof message.method === "string" ? message.method : undefined;
    this.#handlers.log?.({
      direction: "in",
      kind: "rpc",
      method: method ?? `response:${String(id)}`,
      chars: line.length,
    });

    if (method !== undefined && id !== undefined) {
      void this.#answer(id, method, message.params);
      return;
    }

    if (method !== undefined) {
      this.#handlers.onNotification?.(method, message.params);
      return;
    }

    if (id !== undefined) {
      this.#settle(id, message);
    }
  }

  #settle(id: number | string, message: Record<string, unknown>): void {
    // Only a real response settles a request; a log line that happens to carry an `id` must not.
    if (message.jsonrpc !== undefined && message.jsonrpc !== "2.0") return;
    if (message.result === undefined && message.error === undefined) return;
    if (typeof id !== "number") return;

    const pending = this.#pending.get(id);
    if (!pending) return;

    this.#pending.delete(id);
    clearTimeout(pending.timer);

    const error = message.error as { code?: number; message?: string } | undefined;
    if (error) {
      pending.fail(new Error(`${pending.method} failed: ${error.message ?? "unknown error"}`));
      return;
    }

    pending.settle(message.result);
  }

  /** Answer an agent-initiated request. An unknown method gets a JSON-RPC method-not-found. */
  async #answer(id: number | string, method: string, params: unknown): Promise<void> {
    let result: unknown;
    try {
      if (!this.#handlers.onRequest) throw new Error(`no handler for ${method}`);
      result = await this.#handlers.onRequest(method, params);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#send({ jsonrpc: "2.0", id, error: { code: JSONRPC_METHOD_NOT_FOUND, message } });
      return;
    }

    this.#send({ jsonrpc: "2.0", id, result });
  }
}
