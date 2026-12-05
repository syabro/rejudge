import { expect, test } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { AcpReviewer, type AcpReviewerOptions } from "../src/acp/reviewer.ts";
import type { ProgressEvent } from "../src/events.ts";

// Real child process, scripted protocol: the transport, progress mapping, permission handling,
// cancel, and failure paths all run for real; only the agent's brain is a script.
const FIXTURE = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));
const launch = { command: process.execPath, args: [FIXTURE] };

function reviewerOptions(overrides: Partial<AcpReviewerOptions> = {}): AcpReviewerOptions {
  return {
    tool: "agy",
    cwd: process.cwd(),
    roleKey: "panel-1",
    modelId: "cli/agy",
    level: "high",
    launch,
    ...overrides,
  };
}

/** Set the fixture's mode and open a reviewer against it. Returns the reviewer and its record file. */
async function openFake(
  mode: string,
  overrides: Partial<AcpReviewerOptions>,
  activitySink?: (event: ProgressEvent) => void,
): Promise<{ reviewer: AcpReviewer; record: string }> {
  const record = recordFile();
  process.env.FAKE_ACP_MODE = mode;
  process.env.FAKE_ACP_RECORD = record;

  const opened = await AcpReviewer.open(reviewerOptions({ activitySink, ...overrides }));
  expect(opened.isOk(), opened.isErr() ? opened.error.error : "").toBe(true);
  if (!opened.isOk()) throw new Error(`could not open the fake agent: ${opened.error.error}`);

  return { reviewer: opened.value, record };
}

/**
 * Run one case against a fresh scripted agent: set its mode, open the reviewer, hand it to the
 * body, and always dispose it. Returns the record file the fixture wrote.
 */
async function withReviewer(
  mode: string,
  overrides: Partial<AcpReviewerOptions>,
  body: (reviewer: AcpReviewer, events: ProgressEvent[]) => Promise<void>,
): Promise<string> {
  const events: ProgressEvent[] = [];
  const { reviewer, record } = await openFake(mode, overrides, (event) => events.push(event));

  try {
    await body(reviewer, events);
  } finally {
    await reviewer.dispose();
  }

  return record;
}

/** A temp file the fixture appends its own event log to. */
function recordFile(): string {
  const file = join(mkdtempSync(join(tmpdir(), "rejudge-acp-")), "record.jsonl");
  writeFileSync(file, "");
  return file;
}

function recordedEvents(file: string): Record<string, unknown>[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("one turn returns the agent's text and reports tool steps as progress", async () => {
  const record = await withReviewer("ok", {}, async (reviewer, events) => {
    const turn = await reviewer.prompt("review this diff");
    expect(turn.isOk()).toBe(true);
    if (turn.isOk()) expect(turn.value).toBe("answer from the fake agent");

    const kinds = events.map((event) =>
      event.kind === "activity" ? `${event.kind}:${event.activity}:${event.phase}` : event.kind,
    );
    expect(kinds).toContain("model_start");
    expect(kinds).toContain("activity:read:start");
    expect(kinds).toContain("activity:read:end");
    expect(kinds).toContain("model_end");
  });

  const prompts = recordedEvents(record).filter((entry) => entry.event === "prompt");
  expect(prompts).toHaveLength(1);
  expect(prompts[0].sessionId).toBe("fake-session");
});

test("the configured level is sent to the agent's effort knob", async () => {
  const record = await withReviewer("ok", { level: "xhigh" }, async (reviewer) => {
    await reviewer.prompt("anything");
  });

  const config = recordedEvents(record).find((entry) => entry.event === "config");
  expect(config?.params).toMatchObject({ sessionId: "fake-session", configId: "effort", value: "xhigh" });
});

test("the configured model is selected before the effort level", async () => {
  const record = await withReviewer("ok", { model: "big", level: "high" }, async (reviewer) => {
    await reviewer.prompt("anything");
  });

  const configs = recordedEvents(record).filter((entry) => entry.event === "config");
  expect(configs.map((entry) => entry.params)).toMatchObject([
    { configId: "model", value: "big" },
    { configId: "effort", value: "high" },
  ]);
});

// The effort levels come from the list the agent returns after the model switch: the default
// model offers xhigh, the big one does not, so nothing is sent for it.
test("the effort level is checked against the selected model's own levels", async () => {
  const record = await withReviewer("ok", { model: "big", level: "xhigh" }, async (reviewer) => {
    await reviewer.prompt("anything");
  });

  const configs = recordedEvents(record).filter((entry) => entry.event === "config");
  expect(configs.map((entry) => entry.params)).toMatchObject([{ configId: "model", value: "big" }]);
});

test("a model the agent does not offer fails as a config error and lists what it offers", async () => {
  process.env.FAKE_ACP_MODE = "ok";

  const opened = await AcpReviewer.open(reviewerOptions({ model: "huge" }));

  expect(opened.isErr()).toBe(true);
  if (opened.isErr()) {
    expect(opened.error.error).toBe('agy does not offer model "huge" — available: small, big');
    expect(opened.error.retryable).toBe(false);
  }
});

test("an empty answer is a failure, not a silent success", async () => {
  await withReviewer("empty", {}, async (reviewer) => {
    const turn = await reviewer.prompt("anything");
    expect(turn.isErr()).toBe(true);
    if (turn.isErr()) {
      expect(turn.error.error).toMatch(/empty text/i);
    }
  });
});

test("a cancel reaches the agent as session/cancel and reports as cancelled", async () => {
  const record = await withReviewer("hang", {}, async (reviewer) => {
    const controller = new AbortController();
    const turn = reviewer.prompt("anything", controller.signal);
    setTimeout(() => controller.abort(), 100);

    const result = await turn;
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.aborted).toBe(true);
    }
    expect(reviewer.aborted).toBe(true);
  });

  expect(recordedEvents(record).some((entry) => entry.event === "cancel")).toBe(true);
});

test("a stalled turn fails as retryable and takes the agent down", async () => {
  await withReviewer("hang", { idleTimeoutMs: 300 }, async (reviewer) => {
    const turn = await reviewer.prompt("anything");
    expect(turn.isErr()).toBe(true);
    if (turn.isErr()) {
      expect(turn.error.retryable).toBe(true);
      expect(turn.error.error).toMatch(/no activity from the agent/i);
    }
  });
});

// The cap is on silence, not on the turn: five steps 150ms apart outlast a 300ms cap in total
// (about 600ms) and the turn still finishes.
// The ceiling stops a busy agent too: the same five steps keep the silence clock alive, and the
// turn limit ends them anyway. It is not retried.
test("a busy turn is stopped at the turn limit and is not retried", async () => {
  await withReviewer("steps", { idleTimeoutMs: 10_000, turnLimitMs: 300 }, async (reviewer) => {
    const turn = await reviewer.prompt("anything");
    expect(turn.isErr()).toBe(true);
    if (turn.isErr()) {
      expect(turn.error.error).toMatch(/turn ran past the 0m limit/);
      expect(turn.error.retryable).toBe(false);
      expect(turn.error.aborted).toBe(false);
    }
  });
});

test("a turn longer than the cap succeeds while the agent keeps working", async () => {
  await withReviewer("steps", { idleTimeoutMs: 300 }, async (reviewer) => {
    const turn = await reviewer.prompt("anything");
    expect(turn.isOk(), turn.isErr() ? turn.error.error : "").toBe(true);
    if (turn.isOk()) expect(turn.value).toBe("answer from the fake agent");
  });
});

test("an agent that dies mid-turn fails as retryable", async () => {
  await withReviewer("exit", {}, async (reviewer) => {
    const turn = await reviewer.prompt("anything");
    expect(turn.isErr()).toBe(true);
    if (turn.isErr()) {
      expect(turn.error.retryable).toBe(true);
    }
  });
});

test("dispose stops the agent process and is safe to call twice", async () => {
  const { reviewer } = await openFake("ok", {});
  await reviewer.prompt("anything");
  await reviewer.dispose();
  await reviewer.dispose();

  // A disposed reviewer refuses work instead of hanging on a dead pipe.
  const after = await reviewer.prompt("anything");
  expect(after.isErr()).toBe(true);
});

test("opening a tool whose command is not on PATH fails with the tool named", async () => {
  const opened = await AcpReviewer.open(
    reviewerOptions({ tool: "devin", launch: { command: "definitely-not-an-agent", args: [] } }),
  );

  expect(opened.isErr()).toBe(true);
  if (opened.isErr()) expect(opened.error.error).toMatch(/could not start devin over ACP/);
});

test("a cancel during startup reports as cancelled, not as a broken tool", async () => {
  process.env.FAKE_ACP_MODE = "mute";
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);

  const opened = await AcpReviewer.open(reviewerOptions({ signal: controller.signal }));

  expect(opened.isErr()).toBe(true);
  if (opened.isErr()) {
    expect(opened.error.aborted).toBe(true);
    expect(opened.error.error).toBe("cancelled");
  }
});

test("an agent that exits while starting reports its stderr and is not retried", async () => {
  process.env.FAKE_ACP_MODE = "crash";

  const opened = await AcpReviewer.open(reviewerOptions());

  expect(opened.isErr()).toBe(true);
  if (opened.isErr()) {
    expect(opened.error.error).toMatch(/could not start agy over ACP/);
    expect(opened.error.error).toMatch(/not logged in/);
    expect(opened.error.retryable).toBe(false);
  }
});

test("a bare null line and a log line with an id do not break the turn", async () => {
  await withReviewer("noise", {}, async (reviewer) => {
    const turn = await reviewer.prompt("anything");
    expect(turn.isOk(), turn.isErr() ? turn.error.error : "").toBe(true);
    if (turn.isOk()) expect(turn.value).toBe("answer from the fake agent");
  });
});

test("the answer is what follows the last tool call, not the turn's narration", async () => {
  await withReviewer("narration", {}, async (reviewer) => {
    const turn = await reviewer.prompt("anything");
    expect(turn.isOk()).toBe(true);
    if (turn.isOk()) {
      expect(turn.value).toBe("answer from the fake agent");
      expect(turn.value).not.toContain("Let me look first");
    }
  });
});

test("a read-only run approves one action, a full-access run takes the standing grant", async () => {
  for (const [fullTools, expected] of [
    [false, "allow-once"],
    [true, "allow-always"],
  ] as const) {
    const record = await withReviewer("permission", { fullTools }, async (reviewer) => {
      const turn = await reviewer.prompt("needs a write");
      expect(turn.isOk(), turn.isErr() ? turn.error.error : "").toBe(true);
    });

    const granted = recordedEvents(record).find((entry) => entry.event === "permission");
    expect(granted?.result).toEqual({ outcome: { outcome: "selected", optionId: expected } });
  }
});

test("an agent request with a string id is answered too", async () => {
  const record = await withReviewer("string-id", {}, async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
  });

  const answered = recordedEvents(record).find((entry) => entry.event === "unknown_request_response");
  const message = answered?.message as { id?: unknown; error?: { code?: number } } | undefined;
  expect(message?.id).toBe("req-abc");
  // -32601 is JSON-RPC's own "method not found", an external protocol constant, not ours.
  expect(message?.error?.code).toBe(-32601);
});

// PNL-093: a later process loads the saved session instead of opening a new one.
for (const mode of ["ok", "load-trailing"]) {
  test(`a loaded session answers its own turn, not the replay (${mode})`, async () => {
    const record = await withReviewer(mode, { resumeSessionId: "saved-1" }, async (reviewer, events) => {
      expect(reviewer.sessionId).toBe("saved-1");
      // Any trailing replay has arrived by the time the first turn starts.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(events).toEqual([]);

      const turn = await reviewer.prompt("what did I say before?");
      expect(turn.isOk()).toBe(true);
      if (turn.isOk()) expect(turn.value).toBe("answer from the fake agent");
      expect(events.some((event) => event.kind === "activity" && event.detail === "Old step")).toBe(false);
    });

    const recorded = recordedEvents(record);
    expect(recorded.filter((entry) => entry.event === "load")).toEqual([
      { event: "load", params: { sessionId: "saved-1", cwd: process.cwd(), mcpServers: [] } },
    ]);
    expect(recorded.find((entry) => entry.event === "prompt")?.sessionId).toBe("saved-1");
    // The saved session keeps its model and level, and the recorded ones are applied again.
    expect(recorded.filter((entry) => entry.event === "config")).toHaveLength(1);
  });
}

test("a saved session the agent no longer has fails the load with the tool named", async () => {
  process.env.FAKE_ACP_MODE = "load-missing";

  const opened = await AcpReviewer.open(reviewerOptions({ resumeSessionId: "gone" }));

  expect(opened.isErr()).toBe(true);
  if (opened.isErr()) {
    expect(opened.error.error).toMatch(/could not load the saved agy session over ACP/);
    expect(opened.error.error).toMatch(/session gone not found/);
    expect(opened.error.retryable).toBe(false);
  }
});

test("an agent that cannot load sessions fails the resume instead of opening a new one", async () => {
  const record = recordFile();
  process.env.FAKE_ACP_MODE = "no-load";
  process.env.FAKE_ACP_RECORD = record;

  const opened = await AcpReviewer.open(reviewerOptions({ resumeSessionId: "saved-1" }));

  expect(opened.isErr()).toBe(true);
  if (opened.isErr()) expect(opened.error.error).toMatch(/agy.*does not support loading a saved session/);
  expect(recordedEvents(record).filter((entry) => entry.event === "load")).toEqual([]);
});
