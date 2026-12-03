# atomic-acp (ACP adapter for atomic-coding-agent)

This repository implements an **Agent Client Protocol (ACP)** adapter for **Atomic** (`@bastani/atomic`) without modifying Atomic.

- ACP side: **JSON-RPC 2.0 over stdio** using `@agentclientprotocol/sdk` (TypeScript)
- Atomic side: spawn `atomic --mode rpc` and communicate via **newline-delimited JSON** over stdio

## Architecture (MVP)

### 1 ACP session ↔ 1 Atomic subprocess

Atomic RPC mode is effectively single-session, so the adapter maps:

- `session/new` → spawn a dedicated `atomic --mode rpc` process
- `session/prompt` → send `{type:"prompt"}` to that process and stream events back as `session/update`
- `session/cancel` → send `{type:"abort"}`

### ACP server wiring (modeled after opencode)

Use `@agentclientprotocol/sdk`:

- `ndJsonStream(input, output)` to speak ACP over stdio
- `new AgentSideConnection((conn) => new AtomicAcpAgent(conn, config), stream)`

## Implementation constraints / decisions

- Do **not** implement ACP client-side FS/terminal delegation in MVP. Atomic already reads/writes and executes locally.
- Pass ACP `mcpServers` to Atomic through a private per-session extension that calls `pi.registerMcpServer` (see `src/acp/mcp-servers.ts`, `src/atomic-rpc/adapter-extension.ts`). Never write the user's or project's `mcp.json`.
- Stream Atomic assistant text as ACP `agent_message_chunk` and reasoning as `agent_thought_chunk`.
- Tool events: map Atomic tool execution events to ACP `tool_call` / `tool_call_update` (as text content).
- A prompt ends by its turn's last assistant reply, never a background run's: `rawStopReason: "refusal"` ends it as `refusal`, `stopReason: "length"` as `max_tokens`, and `stopReason: "error"` (or `"aborted"` without a `session/cancel`) fails `session/prompt` with a JSON-RPC `-32603` error whose message is Atomic's `errorMessage` passed through `conciseError` (`src/acp/redact.ts`: credentials redacted, first line, 500 characters) and whose `data` holds what Atomic recorded of the failure: `retryAfterMs` (a finite wait), `status` (from its `*_response_failure` diagnostic), and `provider` and `model` (plain names only: never one with a URL, user info, or anything `redactSecrets` would take out). Atomic does not redact provider errors, so nothing of `errorMessage` leaves without `redactSecrets`. Every regular expression in `redact.ts` lives in its `PATTERNS` and must stay linear in the text. `test/unit/redact-patterns.test.ts` checks each with `recheck`, and `test/timing/redact-timing.test.ts` times each on a megabyte of its own fragments, which also catches what `recheck` misses in lookbehinds. Repetition that could backtrack, such as layers of percent-encoding, is a bounded loop in code instead. A new credential shape goes into the corpus in `test/unit/redact-corpus.test.ts`. A cancel always ends as `cancelled`.

## Dev workflow

- Install deps: `npm install` (CI runs Node 24 with `npm ci`).
- Run in dev: `npm run dev`
- Build: `npm run build`
- Smoke test (stdio): `npm run smoke`
- Real Atomic smoke test (build first; requires provider credentials): `npm run smoke:e2e:atomic`
- Typecheck: `npm run typecheck` (TypeScript 7, as Atomic uses)
- Lint and format check: `npm run lint` (Biome with Atomic's configuration; `npm run format` writes the formatting)
- Test: `npm run test`; `npm run test:timing` runs the time limits, which CI runs alone after the other checks

## Manual testing notes

Once the adapter runs, it should behave like an ACP agent on stdio.

Quick sanity test (example):

```bash
# Send initialize request via stdin (exact fields depend on ACP SDK version)
# echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}' | node dist/index.js
```

For real validation, test with an ACP client (e.g. Zed external agent).

## Coding guidelines

- Keep ACP protocol handling in `src/acp/*`.
- Keep Atomic RPC subprocess logic in `src/atomic-rpc/*`.
- Prefer small translation functions (Atomic event → ACP session/update) with unit tests.
- Be strict about streaming and process cleanup (handle exit, drain stdout/stderr, timeouts).
- Avoid producing unnecessary comments! Use comments sparingly to explain non-obvious decisions, not to narrate code.
- Avoid using `any` in TypeScript; prefer explicit types and interfaces. Only use `any` when absolutely necessary (e.g. for untyped external data).

## Validation

- After making code edits, run formatting before finishing the task. Use `npm run format` when it is safe to format the whole worktree; otherwise use the narrowest safe formatter command for the files you touched.
- If formatting is skipped or fails, say so explicitly in the final response.

## Source control

- **DO NOT** commit unless explicitly asked!

## Client information

- Current ACP client is Zed

## References

- ACP protocol documentation and specs: https://agentclientprotocol.com/llms.txt
- Zed external agent configuration: https://zed.dev/docs/agents/external-agents/
- Atomic documentation: `docs/rpc.md`, `docs/rpc/`, `docs/sessions.md`, `docs/settings.md`, and `docs/session-format.md` in the installed Atomic distribution.
