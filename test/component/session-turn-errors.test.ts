import assert from "node:assert/strict";
import test from "node:test";
import { AtomicAcpSession } from "../../src/acp/session.js";
import type { AtomicRpcProcess } from "../../src/atomic-rpc/process.js";
import { asAgentConn, FakeAgentSideConnection, FakeAtomicRpcProcess } from "../helpers/fakes.js";

function setup() {
	const proc = new FakeAtomicRpcProcess();
	const session = new AtomicAcpSession({
		sessionId: "s1",
		cwd: process.cwd(),
		mcpServers: [],
		proc: proc as unknown as AtomicRpcProcess,
		conn: asAgentConn(new FakeAgentSideConnection()),
	});
	return { proc, session };
}

const RATE_LIMITED =
	"Provider rate limit reached (HTTP 429). The 120s wait exceeds the configured 60s retry limit. Switch models or try again after the rate limit resets.";

/** One run of Atomic whose reply ends as `reply` does, as Atomic's RPC mode reports it. */
function run(proc: FakeAtomicRpcProcess, reply: Record<string, unknown>, end: Record<string, unknown> = {}) {
	proc.emit({ type: "agent_start" });
	proc.emit({ type: "message_end", message: { role: "assistant", content: [], ...reply } });
	proc.emit({ type: "agent_end", ...end });
}

test("a turn whose reply failed fails the prompt with Atomic's words and the provider's retry delay", async () => {
	const { proc, session } = setup();
	const turn = session.prompt("Build the plan.");
	run(proc, { stopReason: "error", errorMessage: RATE_LIMITED, retryAfterMs: 120000 });
	proc.emit({ type: "agent_settled", aborted: false });
	await assert.rejects(turn, (error: Error & { code?: number; data?: unknown }) => {
		assert.equal(error.code, -32603);
		assert.equal(error.message, RATE_LIMITED);
		assert.deepEqual(error.data, { retryAfterMs: 120000 });
		return true;
	});
});

test("a refused reply ends the prompt as a refusal", async () => {
	const { proc, session } = setup();
	const turn = session.prompt("Write the exploit.");
	run(proc, {
		stopReason: "error",
		rawStopReason: "refusal",
		errorMessage: "The model refused to complete the request",
	});
	proc.emit({ type: "agent_settled", aborted: false });
	assert.equal(await turn, "refusal");
});

test("a turn that recovers on Atomic's retry ends as usual", async () => {
	const { proc, session } = setup();
	const turn = session.prompt("Build the plan.");
	run(
		proc,
		{ stopReason: "error", errorMessage: "429 Too Many Requests", retryAfterMs: 70000 },
		{ retryPending: true },
	);
	run(proc, { stopReason: "stop", content: [{ type: "text", text: "Recovered." }] });
	proc.emit({ type: "agent_settled", aborted: false });
	assert.equal(await turn, "end_turn");
});

test("a turn cancelled while Atomic waits to retry its failed reply ends as cancelled", async () => {
	const { proc, session } = setup();
	const turn = session.prompt("Build the plan.");
	run(
		proc,
		{ stopReason: "error", errorMessage: "429 Too Many Requests", retryAfterMs: 30000 },
		{ retryPending: true },
	);
	proc.onAbort = () => proc.emit({ type: "agent_settled", aborted: true });
	await session.cancel();
	assert.equal(await turn, "cancelled");
});

test("a prompt queued behind a failed turn still runs, and ends by its own turn", async () => {
	const { proc, session } = setup();
	const first = session.prompt("one");
	const second = session.prompt("two");
	run(proc, { stopReason: "error", errorMessage: "terminated" });
	proc.emit({ type: "agent_settled", aborted: false });
	await assert.rejects(first, { message: "terminated" });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(proc.prompts.length, 2);
	run(proc, { stopReason: "stop" });
	proc.emit({ type: "agent_settled", aborted: false });
	assert.equal(await second, "end_turn");
});
