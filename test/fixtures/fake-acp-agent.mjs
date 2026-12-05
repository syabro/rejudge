#!/usr/bin/env node
// A deterministic Agent Client Protocol server for the transport tests. It speaks the same
// NDJSON JSON-RPC wire as `agy acp` / `devin acp` / `claude-agent-acp`, but answers from a script,
// so the client's framing, progress mapping, permission handling, cancel, and failure paths are
// exercised against a real child process without a model call.
//
// FAKE_ACP_MODE: ok (default) | permission | hang | exit | empty | noise | narration | string-id
//                | mute | crash | steps | no-load | load-missing | load-trailing
// FAKE_ACP_RECORD: file that receives one JSON line per interesting event.
import { appendFileSync } from "node:fs";

const mode = process.env.FAKE_ACP_MODE ?? "ok";
const record = process.env.FAKE_ACP_RECORD;
const sessionId = "fake-session";

let buffer = "";
let promptId = null;
let permissionId = 900;

const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const note = (entry) => {
  if (record) appendFileSync(record, `${JSON.stringify(entry)}\n`);
};
const configOptions = [
  {
    id: "model",
    category: "model",
    type: "select",
    currentValue: "small",
    options: [{ value: "small" }, { value: "big" }],
  },
  {
    id: "effort",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    options: [{ value: "low" }, { value: "high" }, { value: "xhigh" }],
  },
];
const update = (u) => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const respond = (id, result) => write({ jsonrpc: "2.0", id, result });

// Real agents log their own lines to stdout; the client must skip them, not fail.
process.stdout.write("fake-acp: starting\n");

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line) handle(JSON.parse(line));
    newline = buffer.indexOf("\n");
  }
});

function handle(message) {
  const { id, method, params } = message;

  if ((id === 777 || id === "req-abc") && method === undefined) {
    note({ event: "unknown_request_response", message });
    return;
  }

  // A response to our own permission request.
  if (id === permissionId && method === undefined) {
    note({ event: "permission", result: message.result });
    finishTurn();
    return;
  }

  switch (method) {
    case "initialize":
      // A startup that never answers, for the cancel-during-handshake case.
      if (mode === "mute") return;
      // An agent that explains itself on stderr and exits, like a CLI without a login.
      if (mode === "crash") {
        process.stderr.write("fake-acp: not logged in\n", () => setTimeout(() => process.exit(2), 50));
        return;
      }
      respond(id, {
        protocolVersion: 1,
        agentCapabilities: mode === "no-load" ? {} : { loadSession: true },
        agentInfo: { name: "fake-acp", version: "1" },
      });
      if (mode === "unknown-request") {
        write({ jsonrpc: "2.0", id: 777, method: "vendor/unknown", params: {} });
      }
      if (mode === "string-id") {
        write({ jsonrpc: "2.0", id: "req-abc", method: "vendor/unknown", params: {} });
      }
      return;
    case "session/new":
      respond(id, { sessionId, configOptions });
      return;
    case "session/load":
      note({ event: "load", params });
      if (mode === "load-missing") {
        write({ jsonrpc: "2.0", id, error: { code: -32002, message: `session ${params?.sessionId} not found` } });
        return;
      }
      // A real agent replays the saved conversation before it answers the load. The old answer
      // must never become the answer of a later turn.
      write(update({ sessionUpdate: "tool_call", toolCallId: "old-call", title: "Old step", kind: "read", status: "pending" }));
      write(update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD ANSWER" } }));
      respond(id, { configOptions });
      if (mode === "load-trailing") {
        write(update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "TRAILING REPLAY" } }));
      }
      return;
    case "session/set_config_option":
      note({ event: "config", params });
      // The big model offers its own effort levels, grouped under a header like some agents do.
      if (params?.configId === "model" && params?.value === "big") {
        respond(id, {
          configOptions: [
            {
              id: "effort",
              category: "thought_level",
              type: "select",
              currentValue: "high",
              options: [{ group: "levels", name: "Levels", options: [{ value: "high" }, { value: "max" }] }],
            },
          ],
        });
        return;
      }
      respond(id, { configOptions: [] });
      return;
    case "session/prompt":
      promptId = id;
      note({ event: "prompt", text: params?.prompt?.[0]?.text ?? null, sessionId: params?.sessionId ?? null });
      return startTurn();
    case "session/cancel":
      note({ event: "cancel" });
      if (promptId !== null) {
        respond(promptId, { stopReason: "cancelled" });
        promptId = null;
      }
      return;
    default:
      if (id !== undefined) {
        write({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${method}` } });
      }
  }
}

function startTurn() {
  if (mode === "hang") return;

  // A long turn made of short steps: five tool calls 150ms apart, then the answer.
  if (mode === "steps") {
    let step = 0;
    const next = () => {
      step += 1;
      const toolCallId = `step-${step}`;
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId, title: `Step ${step}`, kind: "read", status: "pending" } },
      });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId, status: "completed" } },
      });

      if (step < 5) {
        setTimeout(next, 150);
        return;
      }
      finishTurn();
    };
    return next();
  }

  if (mode === "exit") return process.exit(3);

  if (mode === "noise") {
    // A bare `null` line and a log line that carries a numeric `id` — both must not break us.
    process.stdout.write("null\n");
    process.stdout.write('{"id":1,"level":"info","msg":"log line"}\n');
  }

  if (mode === "narration") {
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me look first." } },
      },
    });
  }

  write({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call-1",
        title: "Read src/runner.ts",
        kind: "read",
        status: "pending",
      },
    },
  });
  write({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed" },
    },
  });

  if (mode === "permission") {
    write({
      jsonrpc: "2.0",
      id: permissionId,
      method: "session/request_permission",
      params: {
        sessionId,
        options: [
          { optionId: "deny", kind: "reject_once" },
          { optionId: "allow-once", kind: "allow_once" },
          { optionId: "allow-always", kind: "allow_always" },
        ],
      },
    });
    return;
  }

  finishTurn();
}

function finishTurn() {
  const text = mode === "empty" ? "" : "answer from the fake agent";
  write({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  });
  if (promptId !== null) {
    respond(promptId, { stopReason: "end_turn" });
    promptId = null;
  }
}
