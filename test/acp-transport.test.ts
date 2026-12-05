import { expect, test } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcPeer } from "../src/acp/protocol.ts";
import { ACP_TOOLS, missingAcpTools, missingAcpToolMessage, onPath } from "../src/acp/agents.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));

/** A peer wired to the scripted agent, with whatever handlers a case needs. */
function fakePeer(handlers: ConstructorParameters<typeof JsonRpcPeer>[1] = {}, mode = "ok") {
  const child = spawn(process.execPath, [FIXTURE], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, FAKE_ACP_MODE: mode },
  });
  return { child, peer: new JsonRpcPeer(child, handlers) };
}

// The fixture prints its own log line before the handshake, as all three CLIs do, so every case
// below also proves a non-JSON stdout line is skipped instead of breaking the stream.
test("requests correlate by id even when replies arrive in one chunk", async () => {
  const { child, peer } = fakePeer();
  try {
    const init = await peer.request<{ protocolVersion: number }>("initialize", {}, 5_000);
    expect(init.protocolVersion).toBe(1);

    const session = await peer.request<{ sessionId: string }>("session/new", { cwd: process.cwd(), mcpServers: [] }, 5_000);
    expect(session.sessionId).toBe("fake-session");
  } finally {
    peer.close("done");
    child.kill("SIGKILL");
  }
});

test("an error response rejects the request with the agent's message", async () => {
  const { child, peer } = fakePeer();
  try {
    await expect(peer.request("session/unknown_method", {}, 5_000)).rejects.toThrow(/unknown method/i);
  } finally {
    peer.close("done");
    child.kill("SIGKILL");
  }
});

test("a request past its deadline rejects instead of hanging", async () => {
  const { child, peer } = fakePeer({}, "hang");
  try {
    await expect(peer.request("session/prompt", { prompt: [] }, 200)).rejects.toThrow(/timed out/i);
  } finally {
    peer.close("done");
    child.kill("SIGKILL");
  }
});

test("a dead agent fails every in-flight request", async () => {
  const { child, peer } = fakePeer({}, "hang");
  try {
    const inFlight = peer.request("session/prompt", { prompt: [] }, 10_000);
    setTimeout(() => child.kill("SIGKILL"), 50);
    await expect(inFlight).rejects.toThrow(/exited|failed|closed/i);
  } finally {
    peer.close("done");
  }
});

test("an unsupported agent request is answered with method-not-found, not ignored", async () => {
  const { child, peer } = fakePeer({}, "unknown-request");

  try {
    // The agent asks for a method this client does not implement; it must get an answer,
    // and the stream must keep working afterwards.
    await peer.request("initialize", {}, 5_000);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const session = await peer.request<{ sessionId: string }>("session/new", { cwd: process.cwd() }, 5_000);
    expect(session.sessionId).toBe("fake-session");
  } finally {
    peer.close("done");
    child.kill("SIGKILL");
  }
});

test("each supported tool is checked against its own ACP command", () => {
  expect(ACP_TOOLS).toEqual(["claude", "agy", "devin"]);

  // The preflight is the observable side of the start table: every tool reports the command
  // and the install fix it would need.
  const empty = mkdtempSync(join(tmpdir(), "rejudge-empty-path-"));
  const previous = process.env.PATH;
  process.env.PATH = empty;
  try {
    const commands = Object.fromEntries(missingAcpTools(ACP_TOOLS).map((entry) => [entry.tool, entry.command]));
    expect(commands).toEqual({ claude: "claude-agent-acp", agy: "agy", devin: "devin" });
  } finally {
    if (previous === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previous;
    }
  }
});

test("PATH lookup finds a real executable and misses an invented one", () => {
  expect(onPath("definitely-not-an-agent", dirname(process.execPath))).toBe(false);
  expect(onPath("node", [dirname(process.execPath), join(dirname(process.execPath), "nowhere")].join(delimiter))).toBe(true);
  expect(onPath("definitely-not-an-agent")).toBe(false);
});

test("a missing tool is reported once with the install command", () => {
  // Empty PATH makes the lookup deterministic instead of depending on what this machine has.
  const empty = mkdtempSync(join(tmpdir(), "rejudge-empty-path-"));
  const previous = process.env.PATH;
  process.env.PATH = empty;
  try {
    const missing = missingAcpTools(["devin", "devin"]);
    expect(missing).toHaveLength(1);
    expect(missingAcpToolMessage(missing)).toBe(
      'cli/devin needs "devin" on PATH — install the devin CLI and run `devin auth login`',
    );
  } finally {
    if (previous === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previous;
    }
  }
});
