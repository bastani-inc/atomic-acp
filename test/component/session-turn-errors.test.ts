import assert from "node:assert/strict";
import test from "node:test";
import { AtomicAcpSession } from "../../src/acp/session.js";
import type { AtomicRpcProcess } from "../../src/atomic-rpc/process.js";
import { asAgentConn, FakeAgentSideConnection, FakeAtomicRpcProcess } from "../helpers/fakes.js";

function setup() {
	const conn = new FakeAgentSideConnection();
	const proc = new FakeAtomicRpcProcess();
	const session = new AtomicAcpSession({
		sessionId: "s1",
		cwd: process.cwd(),
		mcpServers: [],
		proc: proc as unknown as AtomicRpcProcess,
		conn: asAgentConn(conn),
	});
	return { conn, proc, session };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

const RATE_LIMITED =
	"Provider rate limit reached (HTTP 429). The 120s wait exceeds the configured 60s retry limit. Switch models or try again after the rate limit resets.";

/** One run of Atomic whose reply ends as `reply` does, as Atomic's RPC mode reports it. */
function run(proc: FakeAtomicRpcProcess, reply: Record<string, unknown>, end: Record<string, unknown> = {}) {
	proc.emit({ type: "agent_start" });
	proc.emit({ type: "message_end", message: { role: "assistant", content: [], ...reply } });
	proc.emit({ type: "agent_end", ...end });
}

/** The JSON-RPC error a failed prompt rejected with. */
async function failure(turn: Promise<unknown>): Promise<{ code?: number; message: string; data?: unknown }> {
	try {
		await turn;
	} catch (error) {
		return error as { code?: number; message: string; data?: unknown };
	}
	assert.fail("the prompt did not fail");
}

test("a turn whose reply failed fails the prompt with Atomic's words and the provider's retry delay", async () => {
	const { proc, session } = setup();
	const turn = session.prompt("Build the plan.");
	run(proc, { stopReason: "error", errorMessage: RATE_LIMITED, retryAfterMs: 120000 });
	proc.emit({ type: "agent_settled", aborted: false });
	const error = await failure(turn);
	assert.equal(error.code, -32603);
	assert.equal(error.message, RATE_LIMITED);
	assert.deepEqual(error.data, { retryAfterMs: 120000 });
});

test("a failed turn sends a retry delay only when the provider gave a usable one", async () => {
	for (const [retryAfterMs, data] of [
		[undefined, undefined],
		[Number.NaN, undefined],
		[Number.POSITIVE_INFINITY, undefined],
		[-1, undefined],
		["120000", undefined],
		[0, { retryAfterMs: 0 }],
	] as const) {
		const { proc, session } = setup();
		const turn = session.prompt("one");
		run(proc, { stopReason: "error", errorMessage: "terminated", retryAfterMs });
		proc.emit({ type: "agent_settled", aborted: false });
		assert.deepEqual((await failure(turn)).data, data, String(retryAfterMs));
	}
});

test("a failed turn tells its HTTP status, provider and model as data, and only names and statuses", async () => {
	const { proc, session } = setup();
	const turn = session.prompt("one");
	run(proc, {
		stopReason: "error",
		errorMessage: RATE_LIMITED,
		retryAfterMs: 120000,
		provider: "openai",
		model: "gpt-6-luna",
		diagnostics: [{ type: "provider_response_failure", timestamp: 1, details: { status: 429 } }],
	});
	proc.emit({ type: "agent_settled", aborted: false });
	assert.deepEqual((await failure(turn)).data, {
		retryAfterMs: 120000,
		status: 429,
		provider: "openai",
		model: "gpt-6-luna",
	});

	const odd = session.prompt("two");
	await tick();
	run(proc, {
		stopReason: "error",
		errorMessage: "failed",
		provider: "a provider with spaces and sk-secret",
		model: 42,
		diagnostics: [{ type: "provider_response_failure", details: { status: 4290 } }, null],
	});
	proc.emit({ type: "agent_settled", aborted: false });
	assert.equal((await failure(odd)).data, undefined);

	// A provider or model can be named anything, credentials included: only plain names are sent.
	for (const [provider, model] of [
		["https://alice:mySecretPass999@proxy.internal/v1", ["sk", "proj", "secret1234567890"].join("-")],
		["alice:secretPass999@proxy.internal", ["ghp", "0123456789abcdefghij0123"].join("_")],
		["bedrock", "AKIAIOSFODNN7EXAMPLE"],
	]) {
		const named = session.prompt("three");
		await tick();
		run(proc, { stopReason: "error", errorMessage: "failed", provider, model });
		proc.emit({ type: "agent_settled", aborted: false });
		const data = (await failure(named)).data as Record<string, unknown> | undefined;
		assert.ok(!data?.model, model);
		assert.ok(provider === "bedrock" ? data?.provider === "bedrock" : !data?.provider, provider);
	}
	// Real names pass, and a status only from a diagnostic of a failed response.
	const real = session.prompt("four");
	await tick();
	run(proc, {
		stopReason: "error",
		errorMessage: "failed",
		provider: "amazon-bedrock",
		model: "us.anthropic.claude-sonnet-4-6-v1:0",
		diagnostics: [
			{ type: "some_other_diagnostic", details: { status: 200 } },
			{ type: "bedrock_response_failure", details: { status: 503 } },
		],
	});
	proc.emit({ type: "agent_settled", aborted: false });
	assert.deepEqual((await failure(real)).data, {
		status: 503,
		provider: "amazon-bedrock",
		model: "us.anthropic.claude-sonnet-4-6-v1:0",
	});
});

test("a failed turn's words are redacted, cut to their first line, and say the turn failed when Atomic gave none", async () => {
	for (const [errorMessage, message] of [
		[
			'401: {"message":"Incorrect API key provided: sk-fake-secret-token-9999999999 (Authorization: Bearer gho_secretvalue1234567890abcdef)"}',
			'401: {"message":"Incorrect API key provided: [redacted] (Authorization: Bearer [redacted])"}',
		],
		[
			"Connection error.: Request cannot be constructed from a URL that includes credentials: http://alice:urlSecretPass999@127.0.0.1:9/v1/chat/completions",
			"Connection error.: Request cannot be constructed from a URL that includes credentials: http://[redacted]@127.0.0.1:9/v1/chat/completions",
		],
		["502 Bad Gateway\n<html>\n<body>upstream</body>", "502 Bad Gateway"],
		[undefined, "Atomic's turn failed."],
		["", "Atomic's turn failed."],
		["  \n ", "Atomic's turn failed."],
	] as const) {
		const { proc, session } = setup();
		const turn = session.prompt("one");
		run(proc, { stopReason: "error", errorMessage });
		proc.emit({ type: "agent_settled", aborted: false });
		assert.equal((await failure(turn)).message, message, String(errorMessage));
	}
});

test("what the turn streamed before its reply failed is delivered before the prompt fails", async () => {
	const { conn, proc, session } = setup();
	const turn = session.prompt("one");
	proc.emit({ type: "agent_start" });
	proc.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Part A. " } });
	proc.emit({
		type: "message_update",
		assistantMessageEvent: {
			type: "toolcall_start",
			toolCall: { id: "call-1", name: "read", partialArgs: '{"path":' },
		},
	});
	proc.emit({
		type: "message_end",
		message: { role: "assistant", content: [], stopReason: "error", errorMessage: "terminated" },
	});
	proc.emit({ type: "agent_end" });
	proc.emit({ type: "agent_settled", aborted: false });
	const delivered = await turn.then(
		() => assert.fail("the prompt did not fail"),
		() => conn.updates.map(({ update }) => update),
	);
	assert.ok(
		delivered.some(
			(update) =>
				update.sessionUpdate === "agent_message_chunk" &&
				update.content.type === "text" &&
				update.content.text === "Part A. ",
		),
	);
	// The tool call the model was still writing never runs, and says why it failed.
	const last = delivered.filter((update) => "toolCallId" in update && update.toolCallId === "call-1").at(-1);
	assert.equal(last && "status" in last ? last.status : undefined, "failed");
	assert.match(JSON.stringify(last), /terminated/);
});

test("a message after the failed reply that isn't the assistant's leaves the turn failed", async () => {
	const { proc, session } = setup();
	const turn = session.prompt("one");
	proc.emit({ type: "agent_start" });
	proc.emit({
		type: "message_end",
		message: { role: "assistant", content: [], stopReason: "error", errorMessage: "terminated" },
	});
	proc.emit({ type: "message_end", message: { role: "custom", content: "noted", display: false } });
	proc.emit({ type: "message_end", message: { role: "toolResult", content: [], toolCallId: "t" } });
	proc.emit({ type: "agent_end" });
	proc.emit({ type: "agent_settled", aborted: false });
	assert.equal((await failure(turn)).message, "terminated");
});

test("a refused reply ends the prompt as a refusal, whether Atomic reports it as an error or as a stop", async () => {
	for (const stopReason of ["error", "stop"]) {
		const { proc, session } = setup();
		const turn = session.prompt("Write the exploit.");
		run(proc, { stopReason, rawStopReason: "refusal", errorMessage: "The model refused to complete the request" });
		proc.emit({ type: "agent_settled", aborted: false });
		assert.equal(await turn, "refusal", stopReason);
	}
});

test("a reply cut off at the model's output limit ends the prompt as max_tokens", async () => {
	const { proc, session } = setup();
	const turn = session.prompt("Write a lot.");
	run(proc, { stopReason: "length" });
	proc.emit({ type: "agent_settled", aborted: false });
	assert.equal(await turn, "max_tokens");
});

test("a turn Atomic aborted itself, with no cancel, fails with Atomic's reason or says Atomic stopped it", async () => {
	const { proc, session } = setup();
	const said = session.prompt("one");
	run(proc, { stopReason: "aborted", errorMessage: "Retry deadline passed" });
	proc.emit({ type: "agent_settled", aborted: true });
	assert.equal((await failure(said)).message, "Retry deadline passed");

	const unsaid = session.prompt("two");
	await tick();
	proc.emit({ type: "agent_start" });
	proc.emit({ type: "agent_end" });
	proc.emit({ type: "agent_settled", aborted: true });
	assert.equal((await failure(unsaid)).message, "Atomic stopped the turn before it finished.");

	const blank = session.prompt("three");
	await tick();
	run(proc, { stopReason: "aborted", errorMessage: "  " });
	proc.emit({ type: "agent_settled", aborted: true });
	assert.equal((await failure(blank)).message, "Atomic stopped the turn before it finished.");
});

test("a turn that recovers on Atomic's retry ends as usual, and says nothing of retries that gave up", async () => {
	const { conn, proc, session } = setup();
	const turn = session.prompt("Build the plan.");
	run(
		proc,
		{ stopReason: "error", errorMessage: "429 Too Many Requests", retryAfterMs: 70000 },
		{ retryPending: true },
	);
	run(proc, { stopReason: "stop", content: [{ type: "text", text: "Recovered." }] });
	proc.emit({ type: "auto_retry_end", success: true, attempt: 1 });
	proc.emit({ type: "agent_settled", aborted: false });
	assert.equal(await turn, "end_turn");

	const exhausted = session.prompt("again");
	await tick();
	run(proc, { stopReason: "error", errorMessage: "529 overloaded" });
	proc.emit({ type: "auto_retry_end", success: false, attempt: 3, finalError: "529 overloaded" });
	proc.emit({ type: "agent_settled", aborted: false });
	assert.equal((await failure(exhausted)).message, "529 overloaded");
	const said = conn.updates.flatMap(({ update }) =>
		update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? [update.content.text] : [],
	);
	assert.equal(said.filter((text) => text === "Retry finished, resuming.").length, 1);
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
	assert.equal((await failure(first)).message, "terminated");
	await tick();
	assert.equal(proc.prompts.length, 2);
	run(proc, { stopReason: "stop" });
	proc.emit({ type: "agent_settled", aborted: false });
	assert.equal(await second, "end_turn");
});

test("a background run's failed reply never fails the prompt that joins it", async () => {
	const { proc, session } = setup();
	// A subagent's completion notice started a run; the prompt waits in Atomic's queue behind it.
	proc.emit({ type: "agent_start" });
	proc.promptDisposition = "queued";
	const turn = session.prompt("Next step");
	await tick();
	proc.emit({
		type: "message_end",
		message: { role: "assistant", content: [], stopReason: "error", errorMessage: "terminated" },
	});
	// The prompt joins the run, which ends with no reply of its own, as an extension's message does.
	proc.emit({ type: "message_start", message: { role: "user", content: "Next step" } });
	proc.emit({ type: "message_end", message: { role: "custom", content: "noted", display: false } });
	proc.emit({ type: "agent_end" });
	proc.emit({ type: "agent_settled", aborted: false });
	assert.equal(await turn, "end_turn");
});

test("each prompt's turn starts without the last one's failure", async () => {
	const { proc, session } = setup();
	// An extension command handles the first prompt, though its own model call failed meanwhile.
	let handle!: () => void;
	proc.promptPromise = new Promise<void>((resolve) => {
		handle = resolve;
	});
	proc.promptDisposition = "handled";
	const handled = session.prompt("/check");
	proc.emit({
		type: "message_end",
		message: { role: "assistant", content: [], stopReason: "error", errorMessage: "terminated" },
	});
	handle();
	assert.equal(await handled, "end_turn");

	proc.promptPromise = null;
	proc.promptDisposition = "started";
	const next = session.prompt("two");
	await tick();
	proc.emit({ type: "agent_start" });
	proc.emit({ type: "message_end", message: { role: "custom", content: "noted", display: false } });
	proc.emit({ type: "agent_end" });
	proc.emit({ type: "agent_settled", aborted: false });
	assert.equal(await next, "end_turn");
});
