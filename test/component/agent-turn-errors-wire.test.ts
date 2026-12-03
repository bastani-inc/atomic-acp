import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ClientApp, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { atomicAcpApp } from "../../src/acp/agent.js";
import { SessionStore } from "../../src/acp/session-store.js";
import { AtomicRpcProcess } from "../../src/atomic-rpc/process.js";
import { FakeAtomicRpcProcess } from "../helpers/fakes.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** An ACP client of atomic-acp over ndJSON, as an editor or Chopin's connector is, on fake Atomic processes. */
function wired(t: import("node:test").TestContext) {
	const root = mkdtempSync(join(tmpdir(), "atomic-acp-wire-"));
	const previous = process.env.ATOMIC_CODING_AGENT_DIR;
	process.env.ATOMIC_CODING_AGENT_DIR = root;
	const store = new SessionStore(join(root, "session-map.json"));
	store.upsert({ sessionId: "saved", cwd: root });
	const procs: FakeAtomicRpcProcess[] = [];
	t.mock.method(AtomicRpcProcess, "spawn", async () => {
		const proc = Object.assign(new FakeAtomicRpcProcess(), {
			getState: async () => ({ sessionId: "saved", thinkingLevel: "off" }),
			getAvailableThinkingLevels: async () => ["off"],
		});
		procs.push(proc);
		return proc as unknown as AtomicRpcProcess;
	});
	const toAgent = new TransformStream<Uint8Array, Uint8Array>();
	const toClient = new TransformStream<Uint8Array, Uint8Array>();
	let dispose = () => {};
	atomicAcpApp((agent) => {
		Object.defineProperty(agent, "store", { value: store });
		dispose = () => agent.dispose();
	}).connect(ndJsonStream(toClient.writable, toAgent.readable));
	const connection = new ClientApp()
		.onNotification("session/update", () => {})
		.connect(ndJsonStream(toAgent.writable, toClient.readable));
	t.after(() => {
		connection.close();
		dispose();
		if (previous === undefined) delete process.env.ATOMIC_CODING_AGENT_DIR;
		else process.env.ATOMIC_CODING_AGENT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	});
	const prompt = (text: string) =>
		connection.agent.request("session/prompt", { sessionId: "saved", prompt: [{ type: "text", text }] });
	return { root, connection, procs, prompt };
}

test("session/prompt answers a failed turn with a JSON-RPC error on the wire, and the session's next prompt runs", async (t) => {
	const { root, connection, procs, prompt } = wired(t);
	await connection.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
	await connection.agent.request("session/load", { sessionId: "saved", cwd: root, mcpServers: [] });
	const proc = procs[0]!;

	const failed = prompt("Build the plan.");
	while (proc.prompts.length < 1) await tick();
	proc.emit({ type: "agent_start" });
	proc.emit({
		type: "message_end",
		message: {
			role: "assistant",
			content: [],
			stopReason: "error",
			errorMessage:
				"Provider rate limit reached (HTTP 429). The 120s wait exceeds the configured 60s retry limit. Switch models or try again after the rate limit resets.",
			retryAfterMs: 120000,
		},
	});
	proc.emit({ type: "agent_end" });
	proc.emit({ type: "agent_settled", aborted: false });
	await assert.rejects(failed, (error: unknown) => {
		assert.ok(error instanceof RequestError);
		assert.equal(error.code, -32603);
		assert.equal(
			error.message,
			"Provider rate limit reached (HTTP 429). The 120s wait exceeds the configured 60s retry limit. Switch models or try again after the rate limit resets.",
		);
		assert.deepEqual(error.data, { retryAfterMs: 120000 });
		return true;
	});

	// The next prompt, sent once the failed one has ended, runs on the same session and ends as usual.
	const next = prompt("Try again.");
	while (proc.prompts.length < 2) await tick();
	proc.emit({ type: "agent_start" });
	proc.emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop" } });
	proc.emit({ type: "agent_end" });
	proc.emit({ type: "agent_settled", aborted: false });
	assert.deepEqual(await next, { stopReason: "end_turn" });
	assert.equal(procs.length, 1);
});
