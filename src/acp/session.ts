import { readFileSync } from "node:fs";
import { isAbsolute, resolve as resolvePath } from "node:path";
import type {
	AgentContext,
	ContentBlock,
	McpServer,
	SessionUpdate,
	ToolCallContent,
	ToolCallLocation,
	ToolKind,
} from "@agentclientprotocol/sdk";
import { methods, RequestError } from "@agentclientprotocol/sdk";
import {
	type AtomicExtensionUiResponse,
	AtomicProcessExitError,
	type AtomicRpcEvent,
	AtomicRpcProcess,
	AtomicRpcSpawnError,
	type AtomicSessionStats,
	SESSION_STATS_TIMEOUT_MS,
} from "../atomic-rpc/process.js";
import { maybeAuthRequiredError } from "./auth-required.js";
import {
	type ClientElicitationSupport,
	NO_CLIENT_ELICITATION_SUPPORT,
	requestExtensionDialog,
} from "./elicitation/extension-dialog.js";
import { atomicMcpServersForSpawn } from "./mcp-servers.js";
import { conciseError, redactSecrets } from "./redact.js";
import { expandSlashCommand, type FileSlashCommand } from "./slash-commands.js";
import { toolResultToText } from "./translate/atomic-tools.js";
import {
	bashCommand,
	bashExitCode,
	bashOutputDelta,
	bashResultText,
	bashTerminalContent,
	bashTerminalExitMeta,
	bashTerminalInfoMeta,
	bashTerminalOutputMeta,
	isBashTool,
} from "./translate/bash.js";

type SessionCreateParams = {
	cwd: string;
	mcpServers: McpServer[];
	conn: AgentContext;
	fileCommands?: import("./slash-commands.js").FileSlashCommand[];
	atomicCommand?: string;
	clientElicitationSupport?: ClientElicitationSupport;
	headless?: boolean;
};

export type StopReason = "end_turn" | "cancelled" | "refusal" | "max_tokens";

/** An assistant message as Atomic's RPC mode sends it, with the fields that say how it ended. */
type AtomicReply = {
	role?: unknown;
	stopReason?: unknown;
	rawStopReason?: unknown;
	errorMessage?: unknown;
	retryAfterMs?: unknown;
	provider?: unknown;
	model?: unknown;
	diagnostics?: unknown;
};

/** What a failed turn's JSON-RPC error carries besides its words, each only when Atomic gave it. */
type TurnFailureData = { retryAfterMs?: number; status?: number; provider?: string; model?: string };

/** A provider or model name as Atomic configures it, never free text. */
const NAME = /^[\w.:@/-]{1,100}$/;

/**
 * Whether `value` is a provider's or model's name and nothing that could be a credential: no URL, no user info and
 * nothing `redactSecrets` would take out. A custom provider can be named anything, a URL with its password included.
 */
function isName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		NAME.test(value) &&
		!value.includes("://") &&
		!/:[^@]*@/.test(value) &&
		redactSecrets(value) === value
	);
}

/**
 * What Atomic recorded of a failed reply, as data a client can tell the failure by without its words: the wait the
 * provider asked for (`retryAfterMs`), the HTTP status it answered with, and the provider and model it was asked.
 */
function failureData(reply: AtomicReply): TurnFailureData | undefined {
	const data: TurnFailureData = {};
	const { retryAfterMs, provider, model } = reply;
	if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
		data.retryAfterMs = retryAfterMs;
	}
	// The status a provider answered with, as Atomic records it (`provider_response_failure`, `bedrock_response_failure`).
	const diagnostics = Array.isArray(reply.diagnostics) ? reply.diagnostics : [];
	const status = diagnostics
		.map((diagnostic) => diagnostic as { type?: unknown; details?: { status?: unknown } } | null)
		.filter((diagnostic) => typeof diagnostic?.type === "string" && diagnostic.type.endsWith("_response_failure"))
		.map((diagnostic) => diagnostic?.details?.status)
		.find((value) => typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599);
	if (typeof status === "number") data.status = status;
	if (isName(provider)) data.provider = provider;
	if (isName(model)) data.model = model;
	return Object.keys(data).length ? data : undefined;
}

/** How a turn that Atomic stopped itself, without a cancel, fails when it gave no words for it. */
const STOPPED_BY_ATOMIC = "Atomic stopped the turn before it finished.";

/** A failed turn's JSON-RPC error: Atomic's words, concise and redacted, and what Atomic recorded of the failure. */
function turnFailure(words: unknown, data?: TurnFailureData): RequestError {
	return new RequestError(-32603, conciseError(words), data);
}

/**
 * How a prompt whose turn's last reply is `reply` ends, when not as usual: a reply the model refused (Anthropic's as
 * an error, OpenAI's as a stop) ends it as a refusal, one cut off at the model's output limit as `max_tokens`, one that
 * ended in an error fails it with Atomic's words and the wait the provider asked for (`retryAfterMs`), and one Atomic
 * aborted fails it with Atomic's reason, a cancel aside.
 */
function replyEnd(reply: AtomicReply): "refusal" | "max_tokens" | RequestError | undefined {
	if (reply.rawStopReason === "refusal") return "refusal";
	if (reply.stopReason === "length") return "max_tokens";
	if (reply.stopReason === "error") return turnFailure(reply.errorMessage, failureData(reply));
	if (reply.stopReason === "aborted") {
		const said = typeof reply.errorMessage === "string" && reply.errorMessage.trim() ? reply.errorMessage : undefined;
		return turnFailure(said ?? STOPPED_BY_ATOMIC);
	}
	return undefined;
}

function atomicExitReason(err: Error): string {
	return err instanceof AtomicProcessExitError
		? `Atomic exited (code=${err.exitCode}, signal=${err.signal})`
		: `Atomic exited: ${err.message}`;
}

type PendingTurn = {
	resolve: (reason: StopReason) => void;
	reject: (err: unknown) => void;
	/** Settles once Atomic answered the prompt request, so Atomic has started, queued or handled it. */
	accepted: Promise<unknown>;
};

type QueuedTurn = {
	message: string;
	images: unknown[];
	title?: string;
	resolve: (reason: StopReason) => void;
	reject: (err: unknown) => void;
};

function toUsageUpdate(stats: AtomicSessionStats | null | undefined): SessionUpdate | null {
	const used = stats?.contextUsage?.tokens;
	const size = stats?.contextUsage?.contextWindow;
	if (typeof used !== "number" || !Number.isSafeInteger(used) || used < 0) return null;
	if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return null;
	return { sessionUpdate: "usage_update", used, size };
}

function findUniqueLineNumber(text: string, needle: string): number | undefined {
	if (!needle) return undefined;

	const first = text.indexOf(needle);
	if (first < 0) return undefined;

	const second = text.indexOf(needle, first + needle.length);
	if (second >= 0) return undefined;

	let line = 1;
	for (let i = 0; i < first; i += 1) {
		if (text.charCodeAt(i) === 10) line += 1;
	}
	return line;
}

function getMutationPaths(args: unknown): string[] {
	const record = args as { path?: unknown; file_path?: unknown; input?: unknown } | null;
	const path = record?.path ?? record?.file_path;
	if (typeof path === "string") return [path];
	if (typeof record?.input !== "string") return [];
	return [...record.input.matchAll(/^\[(.+)#[0-9a-fA-F]{4}\]\s*$/gm)].map((match) => match[1]!);
}

function toToolCallLocations(args: unknown, cwd: string, line?: number): ToolCallLocation[] | undefined {
	const paths = getMutationPaths(args);
	if (!paths.length) return undefined;
	return paths.map((path) => ({
		path: isAbsolute(path) ? path : resolvePath(cwd, path),
		...(typeof line === "number" ? { line } : {}),
	}));
}

export class SessionManager {
	private sessions = new Map<string, AtomicAcpSession>();

	/** Dispose all sessions and their underlying Atomic subprocesses. */
	disposeAll(): void {
		for (const [id] of this.sessions) this.close(id);
	}

	/** Get a registered session if it exists (no throw). */
	maybeGet(sessionId: string): AtomicAcpSession | undefined {
		return this.sessions.get(sessionId);
	}

	/** A registered session for `cwd`, other than `exceptSessionId`, whose Atomic is still running. */
	findLive(cwd: string, exceptSessionId?: string): AtomicAcpSession | undefined {
		for (const session of this.sessions.values()) {
			if (session.cwd === cwd && session.sessionId !== exceptSessionId && !session.proc.hasExited) return session;
		}
		return undefined;
	}

	/**
	 * Dispose a session's underlying Atomic process and remove it from the manager.
	 * Used when clients explicitly reload a session and we want a fresh Atomic subprocess.
	 */
	close(sessionId: string): Promise<void> {
		const s = this.sessions.get(sessionId);
		if (!s) return Promise.resolve();
		this.sessions.delete(sessionId);
		s.close();
		try {
			return Promise.resolve(s.proc.dispose?.()).catch(() => {});
		} catch {
			return Promise.resolve();
		}
	}

	/** Close all sessions except the one with `keepSessionId`. */
	closeAllExcept(keepSessionId: string): void {
		for (const [id] of this.sessions) {
			if (id === keepSessionId) continue;
			this.close(id);
		}
	}

	async create(params: SessionCreateParams): Promise<AtomicAcpSession> {
		// Atomic saves the session in its own session store, so the regular `atomic` CLI sees it too.
		let proc: AtomicRpcProcess;
		try {
			proc = await AtomicRpcProcess.spawn({
				cwd: params.cwd,
				atomicCommand: params.atomicCommand,
				mcpServers: atomicMcpServersForSpawn(params.mcpServers),
				headless: params.headless,
				answersQuestionnaires: params.clientElicitationSupport?.form === true,
			});
		} catch (e) {
			if (e instanceof AtomicRpcSpawnError) {
				throw RequestError.internalError({ code: e.code }, e.message);
			}
			throw e;
		}

		let state: any;
		try {
			state = (await proc.getState()) as any;
		} catch {
			state = null;
		}

		const sessionId = typeof state?.sessionId === "string" ? state.sessionId : crypto.randomUUID();

		const session = new AtomicAcpSession({
			sessionId,
			cwd: params.cwd,
			mcpServers: params.mcpServers,
			proc,
			conn: params.conn,
			fileCommands: params.fileCommands ?? [],
			autoTitle: true,
			clientElicitationSupport: params.clientElicitationSupport,
			headless: params.headless,
		});

		this.sessions.set(sessionId, session);
		return session;
	}

	get(sessionId: string): AtomicAcpSession {
		const s = this.sessions.get(sessionId);
		if (!s) throw RequestError.invalidParams(`Unknown sessionId: ${sessionId}`);
		return s;
	}

	/**
	 * Used by session/load: create a session object bound to an existing sessionId/proc
	 * if it isn't already registered.
	 */
	getOrCreate(sessionId: string, params: SessionCreateParams & { proc: AtomicRpcProcess }): AtomicAcpSession {
		const existing = this.sessions.get(sessionId);
		if (existing) return existing;

		const session = new AtomicAcpSession({
			sessionId,
			cwd: params.cwd,
			mcpServers: params.mcpServers,
			proc: params.proc,
			conn: params.conn,
			fileCommands: params.fileCommands ?? [],
			clientElicitationSupport: params.clientElicitationSupport,
			headless: params.headless,
		});

		this.sessions.set(sessionId, session);
		return session;
	}
}

export class AtomicAcpSession {
	readonly sessionId: string;
	readonly cwd: string;
	readonly mcpServers: McpServer[];

	private startupInfo: string | null = null;
	private startupInfoSent = false;
	private initialTitlePending: boolean;
	private lastPublishedTitle: string | null | undefined;
	private titleUpdateQueue: Promise<void> = Promise.resolve();

	readonly proc: AtomicRpcProcess;
	private readonly conn: AgentContext;
	private readonly clientElicitationSupport: ClientElicitationSupport;
	private readonly headless: boolean;
	private fileCommands: FileSlashCommand[];

	// Used to map abort semantics to ACP stopReason.
	// Applies to the currently running turn.
	private cancelRequested = false;

	// Current in-flight turn (if any). Additional prompts are queued.
	private pendingTurn: PendingTurn | null = null;
	private readonly turnQueue: QueuedTurn[] = [];
	// Track tool call statuses and ensure they are monotonic (pending -> in_progress -> completed).
	// Some Atomic events can arrive out of order (e.g. late toolcall_* deltas after execution starts),
	// and clients may hide progress if we ever downgrade back to `pending`.
	private currentToolCalls = new Map<string, "pending" | "in_progress">();

	// Retries and queued continuations may emit multiple agent_end events before settlement.
	private inAgentLoop = false;
	private backgroundTurn = false;

	private fileSnapshots = new Map<string, Array<{ path: string; oldText: string | null }>>();
	private fileMutationToolCallIds = new Set<string>();
	private bashToolCallIds = new Set<string>();
	private bashOutputSnapshots = new Map<string, string>();

	// Ensure `session/update` notifications are sent in order and can be awaited
	// before completing a `session/prompt` request.
	private lastEmit: Promise<void> = Promise.resolve();

	// Set once Atomic exits; every later prompt to this process fails with it.
	private atomicExit: Error | null = null;

	private pendingExtensionDialogs = new Map<string, () => Promise<void>>();

	// The turn whose settlement is under way, so a cancel does not settle it a second time.
	private settlingTurn: PendingTurn | null = null;

	// How the running turn ends if its last reply so far is its last: undefined as usual. Set by the prompt's own
	// replies only, never a background run's, and cleared as each prompt starts its turn.
	private turnEnd: "refusal" | "max_tokens" | RequestError | undefined;

	// Set once the adapter closed this session: nothing more is sent for it.
	private closed = false;
	private readonly detach: Array<() => void> = [];
	constructor(opts: {
		sessionId: string;
		cwd: string;
		mcpServers: McpServer[];
		proc: AtomicRpcProcess;
		conn: AgentContext;
		fileCommands?: FileSlashCommand[];
		clientElicitationSupport?: ClientElicitationSupport;
		autoTitle?: boolean;
		/** No person can answer questions, so extension dialogs are cancelled at once with a notice. */
		headless?: boolean;
	}) {
		this.sessionId = opts.sessionId;
		this.cwd = opts.cwd;
		this.mcpServers = opts.mcpServers;
		this.proc = opts.proc;
		this.conn = opts.conn;
		this.clientElicitationSupport = opts.clientElicitationSupport ?? NO_CLIENT_ELICITATION_SUPPORT;
		this.headless = opts.headless ?? false;
		this.fileCommands = opts.fileCommands ?? [];

		this.initialTitlePending = opts.autoTitle ?? false;
		this.detach.push(this.proc.onEvent((ev) => this.handleAtomicEvent(ev)));
		const offExit = this.proc.onExit?.((err) => this.handleAtomicExit(err));
		if (offExit) this.detach.push(offExit);
	}

	setStartupInfo(text: string) {
		this.startupInfo = text;
		this.startupInfoSent = false;
	}

	setFileCommands(fileCommands: FileSlashCommand[]) {
		this.fileCommands = fileCommands;
	}

	/**
	 * Best-effort attempt to send startup info outside of a prompt turn.
	 * Some clients (e.g. Zed) may only render agent messages once the UI is ready;
	 * callers can invoke this shortly after session/new returns.
	 */
	sendStartupInfoIfPending(): void {
		if (this.startupInfoSent || !this.startupInfo) return;
		this.startupInfoSent = true;

		this.emit({
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: this.startupInfo },
		});
	}

	private sendStartupInfoOnFirstPromptIfPending(): void {
		this.sendStartupInfoIfPending();
	}

	async prompt(message: string, images: unknown[] = [], title?: string): Promise<StopReason> {
		// Keep a prompt-path fallback because some clients may ignore the best-effort
		// pre-prompt notification sent right after session/new.
		this.sendStartupInfoOnFirstPromptIfPending();

		// Atomic RPC mode disables slash command expansion, so we do it here.
		const expandedMessage = expandSlashCommand(message, this.fileCommands);

		const turnPromise = new Promise<StopReason>((resolve, reject) => {
			const queued: QueuedTurn = { message: expandedMessage, images, title, resolve, reject };

			// If a turn is already running, enqueue.
			if (this.pendingTurn) {
				this.turnQueue.push(queued);

				// Best-effort: notify client that a prompt was queued.
				// This doesn't work in Zed yet, needs to be revisited
				this.emit({
					sessionUpdate: "agent_message_chunk",
					content: {
						type: "text",
						text: `Queued message (position ${this.turnQueue.length}).`,
					},
				});

				// Also publish queue depth via session info metadata.
				// This also not visible in the client
				this.emit({
					sessionUpdate: "session_info_update",
					_meta: { atomicAcp: { queueDepth: this.turnQueue.length, running: true } },
				});

				return;
			}

			// No turn is running; start immediately.
			this.startTurn(queued);
		});

		return turnPromise;
	}

	/**
	 * Cancel the running prompt and the queued ones. Like Esc in Atomic, this stops the session's current
	 * run only: subagents and background shells it launched keep running.
	 */
	async cancel(): Promise<void> {
		this.cancelRequested = true;

		if (this.turnQueue.length) {
			const queued = this.turnQueue.splice(0, this.turnQueue.length);
			for (const t of queued) t.resolve("cancelled");

			this.emit({
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "Cleared queued prompts." },
			});
			this.emit({
				sessionUpdate: "session_info_update",
				_meta: { atomicAcp: { queueDepth: 0, running: Boolean(this.pendingTurn) } },
			});
		}

		await this.cancelPendingExtensionDialogs();

		const target = this.pendingTurn;
		if (!target) {
			await this.proc.abort();
			return;
		}
		// Atomic queues a prompt sent while another run streams. Once it has, clear_queue takes it back,
		// so the hold abort puts on queued messages can't deliver it with a later prompt.
		await target.accepted;
		if (this.pendingTurn !== target) return;
		await this.proc.clearQueue().catch(() => {});
		// abort answers once Atomic is idle, after the run's agent_settled.
		await this.proc.abort();
		// A prompt that never started a run of its own has no agent_settled to end it.
		if (this.pendingTurn === target && this.settlingTurn !== target && !this.inAgentLoop) await this.settleTurn();
	}

	/**
	 * The adapter stopped this session's Atomic (a reload, another session, a delete): its prompts end as
	 * cancelled now, and nothing more is sent for it, since a session loaded again keeps the same id.
	 */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const off of this.detach.splice(0)) off();
		const turns = [this.pendingTurn, ...this.turnQueue.splice(0)];
		this.pendingTurn = null;
		for (const turn of turns) turn?.resolve("cancelled");
		void this.cancelPendingExtensionDialogs();
	}

	async setSessionName(name: string): Promise<void> {
		return this.enqueueTitleUpdate(async () => {
			await this.proc.setSessionName(name);
			await this.publishTitle(name);
		});
	}

	private enqueueTitleUpdate(update: () => Promise<void>): Promise<void> {
		const result = this.titleUpdateQueue.then(update);
		this.titleUpdateQueue = result.catch(() => {});
		return result;
	}

	publishTitle(title: string | null, updatedAt: string | null = new Date().toISOString()): Promise<void> {
		if (this.lastPublishedTitle === title) return this.lastEmit;
		this.lastPublishedTitle = title;
		this.emit({
			sessionUpdate: "session_info_update",
			title,
			...(updatedAt ? { updatedAt } : {}),
		});
		return this.lastEmit;
	}

	private async maybeAutoTitle(title?: string): Promise<void> {
		if (!this.initialTitlePending || !title) return;
		this.initialTitlePending = false;
		try {
			await this.enqueueTitleUpdate(async () => {
				const state = (await this.proc.getState()) as { sessionName?: unknown } | null;
				const currentTitle = typeof state?.sessionName === "string" ? state.sessionName.trim() : "";
				if (currentTitle) {
					await this.publishTitle(currentTitle);
					return;
				}
				if (this.lastPublishedTitle !== undefined) return;
				await this.proc.setSessionName(title);
				await this.publishTitle(title);
			});
		} catch {
			// Naming is best-effort and must not fail the prompt.
		}
	}

	private emit(update: SessionUpdate): void {
		if (this.closed) return;
		// Serialize update delivery.
		this.lastEmit = this.lastEmit
			.then(() =>
				this.conn.notify(methods.client.session.update, {
					sessionId: this.sessionId,
					update,
				}),
			)
			.catch(() => {
				// Ignore notification errors (client may have gone away). We still want
				// prompt completion.
			});
	}

	private emitAgentText(text: string): void {
		this.emit({
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text },
		});
	}

	private async flushEmits(): Promise<void> {
		await this.lastEmit;
	}

	async publishContextUsage(): Promise<void> {
		try {
			if (typeof this.proc.getSessionStats === "function") {
				const update = toUsageUpdate(await this.proc.getSessionStats(SESSION_STATS_TIMEOUT_MS));
				if (update) this.emit(update);
			}
		} catch {
			// Context usage is auxiliary; it must not fail a prompt.
		}
		await this.flushEmits();
	}

	private emitBashToolCall(id: string, name: string, args: unknown, status: "pending" | "in_progress"): void {
		const exists = this.currentToolCalls.has(id);
		this.currentToolCalls.set(id, status);
		this.bashToolCallIds.add(id);
		this.emit({
			sessionUpdate: exists ? "tool_call_update" : "tool_call",
			toolCallId: id,
			title: bashCommand(args) ?? name,
			kind: "execute",
			status,
			...(!exists ? { content: bashTerminalContent(id), _meta: bashTerminalInfoMeta(id, this.cwd) } : {}),
		});
	}

	private emitBashOutput(
		id: string,
		result: unknown,
		status: "in_progress" | "completed" | "failed",
		isError = false,
	): void {
		const text = bashResultText(result);
		const delta = bashOutputDelta(this.bashOutputSnapshots.get(id) ?? "", text);
		this.bashOutputSnapshots.set(id, text);
		this.emit({
			sessionUpdate: "tool_call_update",
			toolCallId: id,
			status,
			_meta: {
				...(delta ? bashTerminalOutputMeta(id, delta) : {}),
				...(status !== "in_progress" ? bashTerminalExitMeta(id, bashExitCode(result, isError)) : {}),
			},
		});
	}

	private startTurn(t: QueuedTurn): void {
		this.cancelRequested = false;
		this.turnEnd = undefined;

		let accept!: () => void;
		const pending: PendingTurn = {
			resolve: t.resolve,
			reject: t.reject,
			accepted: new Promise<void>((resolve) => {
				accept = resolve;
			}),
		};
		this.pendingTurn = pending;
		void this.maybeAutoTitle(t.title);

		// Publish queue depth (0 because we're starting the turn now).
		this.emit({
			sessionUpdate: "session_info_update",
			_meta: { atomicAcp: { queueDepth: this.turnQueue.length, running: true } },
		});

		// Kick off Atomic, but completion is determined by Atomic events, not the RPC response.
		// Started or queued prompts finish at agent_settled; handled commands start no turn.
		this.proc
			.prompt(t.message, t.images, "followUp")
			.then(async (disposition) => {
				accept();
				if (disposition !== "handled" || this.pendingTurn !== pending) return;
				if (this.inAgentLoop) this.backgroundTurn = true;
				await this.publishContextUsage();
				if (this.pendingTurn !== pending) return;
				pending.resolve(this.cancelRequested ? "cancelled" : "end_turn");
				this.pendingTurn = null;
				const next = this.turnQueue.shift();
				if (next) this.startTurn(next);
				else {
					this.emit({
						sessionUpdate: "session_info_update",
						_meta: { atomicAcp: { queueDepth: 0, running: false } },
					});
				}
			})
			.catch((err) => {
				accept();
				void this.finishActiveAndQueuedFromFailure(err);
			});
	}

	private async finishActiveAndQueuedFromFailure(err: unknown): Promise<void> {
		await this.cancelPendingExtensionDialogs();

		await this.flushEmits();
		if (!this.pendingTurn && this.turnQueue.length === 0) return;

		// A failed prompt is never a successful turn: it ends with a JSON-RPC error unless cancelled.
		// A cancel ends the queue at once, so a prompt still queued here came after it and fails too.
		const failure = maybeAuthRequiredError(err) ?? this.promptFailure(err);
		const queued = this.turnQueue.splice(0);
		if (this.cancelRequested && !maybeAuthRequiredError(err)) this.pendingTurn?.resolve("cancelled");
		else this.pendingTurn?.reject(failure);
		for (const queuedTurn of queued) queuedTurn.reject(failure);

		this.pendingTurn = null;
		this.inAgentLoop = false;

		// If the prompt failed, do not automatically proceed—Atomic may be unhealthy.
		// Drain any queued requests so no client request is left hanging.
		this.emit({
			sessionUpdate: "session_info_update",
			_meta: { atomicAcp: { queueDepth: 0, running: false } },
		});
	}

	private promptFailure(err: unknown): RequestError {
		if (this.atomicExit) {
			const exit = this.atomicExit;
			const data =
				exit instanceof AtomicProcessExitError ? { exitCode: exit.exitCode, signal: exit.signal } : undefined;
			return RequestError.internalError(
				data,
				`${atomicExitReason(exit)} during the prompt. Send another prompt to restart it.`,
			);
		}
		if (err instanceof RequestError) return err;
		return RequestError.internalError(undefined, err instanceof Error ? err.message : String(err));
	}

	/** Close every tool call still open, so none is left in progress after Atomic dies. */
	private failOpenToolCalls(reason: string): void {
		for (const toolCallId of this.currentToolCalls.keys()) {
			const bash = this.bashToolCallIds.has(toolCallId);
			this.emit({
				sessionUpdate: "tool_call_update",
				toolCallId,
				status: "failed",
				// A bash call keeps its terminal; other calls show the reason.
				...(bash ? {} : { content: [{ type: "content", content: { type: "text", text: reason } }] }),
				rawOutput: { error: reason },
			});
		}
		this.currentToolCalls.clear();
		this.bashToolCallIds.clear();
		this.bashOutputSnapshots.clear();
		this.fileSnapshots.clear();
		this.fileMutationToolCallIds.clear();
	}

	/** Fail every tool call the model was still writing (`pending`), which will never run, saying why. */
	private failPendingToolCalls(reason: string): void {
		for (const [toolCallId, status] of this.currentToolCalls) {
			if (status !== "pending") continue;
			const bash = this.bashToolCallIds.has(toolCallId);
			this.emit({
				sessionUpdate: "tool_call_update",
				toolCallId,
				status: "failed",
				...(bash ? {} : { content: [{ type: "content", content: { type: "text", text: reason } }] }),
				rawOutput: { error: reason },
			});
			this.currentToolCalls.delete(toolCallId);
			this.bashToolCallIds.delete(toolCallId);
			this.bashOutputSnapshots.delete(toolCallId);
		}
	}

	private handleAtomicExit(err: Error): void {
		this.atomicExit ??= err;
		this.failOpenToolCalls(atomicExitReason(err));
		void this.cancelPendingExtensionDialogs();

		if (!this.pendingTurn && this.turnQueue.length === 0) return;
		void this.finishActiveAndQueuedFromFailure(err);
	}

	private async cancelPendingExtensionDialogs(): Promise<void> {
		await Promise.all([...this.pendingExtensionDialogs.values()].map((cancel) => cancel()));
	}

	private async writeExtensionUiResponse(response: AtomicExtensionUiResponse): Promise<void> {
		try {
			await this.proc.writeExtensionUiResponse(response);
		} catch {
			this.emitAgentText("Atomic could not receive a structured question response.");
		}
	}

	private async handleExtensionUiRequest(ev: AtomicRpcEvent): Promise<void> {
		const id = typeof ev.id === "string" ? ev.id : null;
		if (!id) return;
		const method = ev.method;
		if (method === "notify") {
			this.emit({
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: typeof ev.message === "string" ? ev.message : "Atomic notification" },
				_meta: {
					atomicAcp: {
						notify: {
							level: ev.notifyType === "warning" || ev.notifyType === "error" ? ev.notifyType : "info",
						},
					},
				},
			});
			return;
		}
		if (!["select", "confirm", "input", "editor", "questionnaire"].includes(String(method))) return;
		if (this.pendingExtensionDialogs.has(id)) return;
		const question = typeof ev.title === "string" && ev.title ? ev.title : `Atomic ${method}`;
		const noPersonAvailable = () =>
			this.emitAgentText(`No person is available to answer "${question}", so Atomic was told it was cancelled.`);
		if (this.headless) {
			noPersonAvailable();
			await this.writeExtensionUiResponse({ type: "extension_ui_response", id, cancelled: true });
			return;
		}
		if (!this.clientElicitationSupport.form && (method === "input" || method === "editor")) {
			this.emitAgentText(`Atomic ${method} UI request is not supported in ACP yet; cancelling it.`);
		}
		if (this.cancelRequested) {
			await this.writeExtensionUiResponse({ type: "extension_ui_response", id, cancelled: true });
			return;
		}
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const completion = Promise.resolve().then(async () => {
			try {
				const response = await requestExtensionDialog(
					this.conn,
					this.sessionId,
					ev,
					this.clientElicitationSupport.form,
					controller.signal,
					noPersonAvailable,
				);
				if (timer) clearTimeout(timer);
				await this.writeExtensionUiResponse(response);
			} finally {
				if (timer) clearTimeout(timer);
				this.pendingExtensionDialogs.delete(id);
			}
		});
		const cancel = async () => {
			controller.abort();
			await completion;
		};
		this.pendingExtensionDialogs.set(id, cancel);
		if (typeof ev.timeout === "number" && Number.isFinite(ev.timeout) && ev.timeout >= 0) {
			timer = setTimeout(() => controller.abort(), ev.timeout);
		}
		await completion;
	}

	/** Ends the prompt with its turn: `aborted` when Atomic settled it as aborted. */
	private async settleTurn(aborted = false): Promise<void> {
		this.settlingTurn = this.pendingTurn;
		await this.cancelPendingExtensionDialogs();

		// A turn Atomic aborted itself, with no reply to say why, failed all the same.
		const ended = this.turnEnd ?? (aborted ? turnFailure(STOPPED_BY_ATOMIC) : "end_turn");
		// A tool call the model was still writing when its reply failed never runs.
		if (ended instanceof RequestError && !this.cancelRequested) this.failPendingToolCalls(ended.message);

		// Ensure all updates derived from Atomic events are delivered before we resolve
		// the ACP `session/prompt` request.
		await this.publishContextUsage();

		const end = this.cancelRequested ? "cancelled" : ended;
		if (end instanceof RequestError) this.pendingTurn?.reject(end);
		else this.pendingTurn?.resolve(end);
		this.pendingTurn = null;
		this.settlingTurn = null;
		this.inAgentLoop = false;

		// Start next queued prompt, if any.
		const next = this.turnQueue.shift();
		if (next) {
			this.emit({
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `Starting queued message. (${this.turnQueue.length} remaining)` },
			});
			this.startTurn(next);
		} else {
			this.emit({
				sessionUpdate: "session_info_update",
				_meta: { atomicAcp: { queueDepth: 0, running: false } },
			});
		}
	}

	private handleAtomicEvent(ev: AtomicRpcEvent) {
		const type = String((ev as any).type ?? "");

		switch (type) {
			case "session_info_changed": {
				const name = (ev as { name?: unknown }).name;
				if (typeof name === "string" || name === undefined) void this.publishTitle(name ?? null);
				break;
			}

			case "extension_ui_request": {
				void this.handleExtensionUiRequest(ev);
				if (ev.method === "setStatus" && typeof ev.statusText === "string" && ev.statusText) {
					this.emitAgentText(ev.statusText);
				} else if (ev.method === "setWidget" && Array.isArray(ev.widgetLines)) {
					const text = ev.widgetLines.filter((line): line is string => typeof line === "string").join("\n");
					if (text) this.emitAgentText(text);
				}
				break;
			}
			case "message_start": {
				// A prompt sent while a background run streams (one a subagent's completion notice started)
				// joins that run as a queued user message: the run's agent_settled now ends the prompt.
				const role = (ev.message as { role?: unknown } | undefined)?.role;
				if (role === "user" && this.backgroundTurn && this.pendingTurn) this.backgroundTurn = false;
				break;
			}
			case "message_end": {
				const message = ev.message as { role?: string; display?: boolean; content?: unknown } | undefined;
				if (message?.role === "assistant" && this.pendingTurn && !this.backgroundTurn) {
					this.turnEnd = replyEnd(message);
				}
				if (message?.role === "custom" && message.display === true) {
					const text = typeof message.content === "string" ? message.content : toolResultToText(message);
					if (text) this.emitAgentText(text);
				}
				break;
			}
			case "message_update": {
				const ame = (ev as any).assistantMessageEvent;

				// Stream assistant text.
				if (ame?.type === "text_delta" && typeof ame.delta === "string") {
					this.emit({
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: ame.delta } satisfies ContentBlock,
					});
					break;
				}

				if (ame?.type === "thinking_delta" && typeof ame.delta === "string") {
					this.emit({
						sessionUpdate: "agent_thought_chunk",
						content: { type: "text", text: ame.delta } satisfies ContentBlock,
					});
					break;
				}

				// Surface tool calls ASAP so clients (e.g. Zed) can show a tool-in-use/loading UI
				// while the model is still streaming tool call args.
				if (ame?.type === "toolcall_start" || ame?.type === "toolcall_delta" || ame?.type === "toolcall_end") {
					const toolCall =
						// Atomic sometimes includes the tool call directly on the event
						(ame as any)?.toolCall ??
						// ...and always includes it in the partial assistant message at contentIndex
						(ame as any)?.partial?.content?.[(ame as any)?.contentIndex ?? 0];

					const toolCallId = String((toolCall as any)?.id ?? "");
					const toolName = String((toolCall as any)?.name ?? "tool");

					if (toolCallId) {
						const rawInput =
							(toolCall as any)?.arguments && typeof (toolCall as any).arguments === "object"
								? (toolCall as any).arguments
								: (() => {
										const s = String((toolCall as any)?.partialArgs ?? "");
										if (!s) return undefined;
										try {
											return JSON.parse(s);
										} catch {
											return { partialArgs: s };
										}
									})();

						const locations = toToolCallLocations(rawInput, this.cwd);
						const existingStatus = this.currentToolCalls.get(toolCallId);
						// IMPORTANT: never downgrade status (e.g. if we already marked in_progress via tool_execution_start).
						const status = existingStatus ?? "pending";

						if (isBashTool(toolName)) {
							this.emitBashToolCall(toolCallId, toolName, rawInput, status);
						} else if (!existingStatus) {
							this.currentToolCalls.set(toolCallId, "pending");
							this.emit({
								sessionUpdate: "tool_call",
								toolCallId,
								title: toolName,
								kind: toToolKind(toolName),
								status,
								locations,
								rawInput,
							});
						} else {
							// Best-effort: keep rawInput updated while args are streaming.
							// Keep the existing status (pending or in_progress).
							this.emit({
								sessionUpdate: "tool_call_update",
								toolCallId,
								status,
								locations,
								rawInput,
							});
						}
					}

					break;
				}

				// Ignore other delta/event types for now.
				break;
			}

			case "tool_execution_start": {
				const toolCallId = String((ev as any).toolCallId ?? crypto.randomUUID());
				const toolName = String((ev as any).toolName ?? "tool");
				const args = (ev as any).args;
				let line: number | undefined;

				if (isBashTool(toolName)) {
					this.emitBashToolCall(toolCallId, toolName, args, "in_progress");
					break;
				}

				if (toolName === "edit" || toolName === "write") {
					this.fileMutationToolCallIds.add(toolCallId);
					const snapshots = getMutationPaths(args)
						.map((path) => {
							try {
								const oldText = readFileSync(resolvePath(this.cwd, path), "utf8");
								if (typeof args?.oldText === "string") line = findUniqueLineNumber(oldText, args.oldText);
								return { path, oldText };
							} catch (error) {
								if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path, oldText: null };
								return null;
							}
						})
						.filter((snapshot): snapshot is { path: string; oldText: string | null } => snapshot !== null);
					this.fileSnapshots.set(toolCallId, snapshots);
				}

				const locations = toToolCallLocations(args, this.cwd, line);

				// If we already surfaced the tool call while the model streamed it, just transition.
				if (!this.currentToolCalls.has(toolCallId)) {
					this.currentToolCalls.set(toolCallId, "in_progress");
					this.emit({
						sessionUpdate: "tool_call",
						toolCallId,
						title: toolName,
						kind: toToolKind(toolName),
						status: "in_progress",
						locations,
						rawInput: args,
					});
				} else {
					this.currentToolCalls.set(toolCallId, "in_progress");
					this.emit({
						sessionUpdate: "tool_call_update",
						toolCallId,
						status: "in_progress",
						locations,
						rawInput: args,
					});
				}

				break;
			}

			case "tool_execution_update": {
				const toolCallId = String((ev as any).toolCallId ?? "");
				if (!toolCallId) break;

				const partial = (ev as any).partialResult;
				if (this.bashToolCallIds.has(toolCallId)) {
					this.emitBashOutput(toolCallId, partial, "in_progress");
					break;
				}
				const text = this.fileMutationToolCallIds.has(toolCallId) ? "" : toolResultToText(partial);

				this.emit({
					sessionUpdate: "tool_call_update",
					toolCallId,
					status: "in_progress",
					content: text
						? ([{ type: "content", content: { type: "text", text } }] satisfies ToolCallContent[])
						: undefined,
					...(this.fileMutationToolCallIds.has(toolCallId) ? {} : { rawOutput: partial }),
				});
				break;
			}

			case "tool_execution_end": {
				const toolCallId = String((ev as any).toolCallId ?? "");
				if (!toolCallId) break;

				const result = (ev as any).result;
				const isError = Boolean((ev as any).isError);
				if (this.bashToolCallIds.has(toolCallId)) {
					this.emitBashOutput(toolCallId, result, isError ? "failed" : "completed", isError);
					this.currentToolCalls.delete(toolCallId);
					this.bashToolCallIds.delete(toolCallId);
					this.bashOutputSnapshots.delete(toolCallId);
					break;
				}
				const text = toolResultToText(result);

				const snapshots = this.fileSnapshots.get(toolCallId) ?? [];
				let content: ToolCallContent[] | undefined;
				if (!isError) {
					for (const snapshot of snapshots) {
						try {
							const path = resolvePath(this.cwd, snapshot.path);
							const newText = readFileSync(path, "utf8");
							if (newText !== snapshot.oldText) {
								content ??= [];
								content.push({ type: "diff", path, oldText: snapshot.oldText, newText });
							}
						} catch {
							// Fall back to the tool's text when the file cannot be read.
						}
					}
				}
				const hasStructuredDiff = Boolean(content?.length);

				// Fallback: just text content.
				if (!content && text) {
					content = [{ type: "content", content: { type: "text", text } }] satisfies ToolCallContent[];
				}

				this.emit({
					sessionUpdate: "tool_call_update",
					toolCallId,
					status: isError ? "failed" : "completed",
					content,
					...(hasStructuredDiff ? {} : { rawOutput: result }),
				});

				this.currentToolCalls.delete(toolCallId);
				this.fileSnapshots.delete(toolCallId);
				this.fileMutationToolCallIds.delete(toolCallId);
				break;
			}

			case "auto_retry_start": {
				this.emit({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: formatAutoRetryMessage(ev) } satisfies ContentBlock,
				});
				break;
			}

			case "auto_retry_end": {
				// Retries that gave up resume nothing: the turn ends with the error they could not get past.
				if ((ev as { success?: unknown }).success === false) break;
				this.emit({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "Retry finished, resuming." } satisfies ContentBlock,
				});
				break;
			}

			case "compaction_start":
			case "auto_compaction_start": {
				this.emit({
					sessionUpdate: "agent_message_chunk",
					content: {
						type: "text",
						text: "Compacting context...",
					} satisfies ContentBlock,
				});
				break;
			}

			case "compaction_end":
			case "auto_compaction_end": {
				this.emit({
					sessionUpdate: "agent_message_chunk",
					content: {
						type: "text",
						text: "Context compaction finished.",
					} satisfies ContentBlock,
				});
				break;
			}

			case "agent_start": {
				this.inAgentLoop = true;
				this.backgroundTurn = !this.pendingTurn;
				break;
			}

			case "turn_end": {
				// Atomic uses `turn_end` for sub-steps (e.g. tool_use) and will often start another turn.
				// Do NOT resolve the ACP prompt here; wait for agent_settled.
				break;
			}

			case "agent_end": {
				this.inAgentLoop = false;
				break;
			}

			case "agent_settled": {
				if (this.backgroundTurn || !this.pendingTurn) {
					this.backgroundTurn = false;
					this.inAgentLoop = false;
					break;
				}
				void this.settleTurn((ev as { aborted?: unknown }).aborted === true);
				break;
			}

			default:
				break;
		}
	}
}

function formatAutoRetryMessage(ev: AtomicRpcEvent): string {
	const attempt = Number((ev as any).attempt);
	const maxAttempts = Number((ev as any).maxAttempts);
	const delayMs = Number((ev as any).delayMs);

	if (!Number.isFinite(attempt) || !Number.isFinite(maxAttempts) || !Number.isFinite(delayMs)) {
		return "Retrying...";
	}

	let delaySeconds = Math.round(delayMs / 1000);
	if (delayMs > 0 && delaySeconds === 0) delaySeconds = 1;

	return `Retrying (attempt ${attempt}/${maxAttempts}, waiting ${delaySeconds}s)...`;
}

function toToolKind(toolName: string): ToolKind {
	switch (toolName) {
		case "read":
			return "read";
		case "write":
		case "edit":
			return "edit";
		case "bash":
			return "execute";
		default:
			return "other";
	}
}
