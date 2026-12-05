import type { Result } from "neverthrow";
import type { RoleKey } from "./events.ts";

/**
 * A failure from one reviewer or judge turn. Carried in the `Err` arm so callers report the
 * failing agent as structured data instead of parsing a message.
 */
export interface AgentFailure {
  /** The `provider/model` id that failed. */
  model: string;
  /** Human-readable failure reason. */
  error: string;
  /** True only when the failure came from the cancel signal. */
  aborted: boolean;
}

/**
 * One reviewer's live conversation. The panel and `ask_panel` talk to this interface instead of
 * the Pi SDK session behind it.
 *
 * `prompt` emits `model_start`, `activity`, and `model_end` events, so a follow-up turn renders
 * like the first one.
 */
export interface LiveReviewer {
  /** True after a turn ended cancelled. The conversation cannot take another question. */
  readonly aborted: boolean;
  /** Ask this same conversation again. Never throws. */
  prompt(text: string, signal?: AbortSignal): Promise<Result<string, AgentFailure>>;
  /** Release the conversation. Idempotent, never throws. */
  dispose(): Promise<void>;
}

/** One reviewer in a panel slot, finished or live. */
export interface AgentResult {
  /** Stable internal address for this agent slot. */
  roleKey: RoleKey;
  /** The `provider/model` id this agent ran on. */
  modelId: string;
  /** The agent's finished answer text. */
  text: string;
  /** The live conversation, kept open for a follow-up; the caller disposes it. */
  reviewer: LiveReviewer;
}
