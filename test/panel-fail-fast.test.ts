import { beforeEach, expect, test, vi } from "vitest";
import { err, ok, type Result } from "neverthrow";
import type { ModelSpec } from "../src/config.ts";
import type { AgentFailure, AgentResult } from "../src/runner.ts";

vi.mock("../src/runner.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/runner.ts")>();
  return { ...actual, runAgent: vi.fn() };
});

const { runAgent } = await import("../src/runner.ts");
const { runPanel } = await import("../src/panel.ts");

const mockedRunAgent = vi.mocked(runAgent);
const SLOW: ModelSpec = { kind: "model", id: "provider/slow", level: "minimal" };
const FAILS: ModelSpec = { kind: "model", id: "provider/fails", level: "minimal" };

function fakeResult(modelId: string): AgentResult {
  return {
    roleKey: "panel-1",
    modelId,
    text: "late success",
    reviewer: { aborted: false, prompt: vi.fn(), dispose: vi.fn() },
  };
}

beforeEach(() => {
  mockedRunAgent.mockReset();
});

test("runPanel aborts in-flight siblings when the first agent fails", async () => {
  let markSlowStarted!: () => void;
  const slowStarted = new Promise<void>((resolve) => {
    markSlowStarted = resolve;
  });
  let slowObservedAbort = false;
  let slowCleanupDone = false;

  mockedRunAgent.mockImplementation(async (spec, _prompt, options): Promise<Result<AgentResult, AgentFailure>> => {
    const modelId = spec.id;
    if (modelId === SLOW.id) {
      markSlowStarted();
      const signal = options?.signal;
      return new Promise((resolve) => {
        const fallback = setTimeout(() => {
          resolve(ok(fakeResult(modelId)));
        }, 50);

        const onAbort = () => {
          slowObservedAbort = Boolean(signal?.aborted);
          clearTimeout(fallback);
          setTimeout(() => {
            slowCleanupDone = true;
            resolve(err({ model: modelId, error: "cancelled", aborted: true }));
          }, 0);
        };

        if (signal?.aborted) {
          onAbort();
        } else {
          signal?.addEventListener("abort", onAbort, { once: true });
        }
      });
    }

    if (modelId === FAILS.id) {
      await slowStarted;
      return err({ model: modelId, error: "boom", aborted: false });
    }

    throw new Error(`unexpected model ${modelId}`);
  });

  const result = await runPanel([SLOW, FAILS], "same prompt");

  expect(result.isErr()).toBe(true);
  if (result.isErr()) {
    expect(result.error).toEqual({ model: FAILS.id, error: "boom", aborted: false });
  }
  expect(slowObservedAbort).toBe(true);
  expect(slowCleanupDone).toBe(true);
});
