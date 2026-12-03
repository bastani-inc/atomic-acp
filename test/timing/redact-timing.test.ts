/**
 * How long redaction takes, run by `npm run test:timing` in a CI step of its own: a time limit is only fair to a
 * runner doing nothing else, and a typecheck or a lint beside it slowed a linear case past it. Each case counts the
 * fastest of three runs, so a pause of the runtime's own is not counted either; a pattern slower than linear is slow
 * every time.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { conciseError, PATTERNS } from "../../src/acp/redact.js";

/** Every pattern redaction uses, by its name in `PATTERNS`. */
const patterns = Object.entries(PATTERNS).flatMap(([name, value]) =>
	Array.isArray(value)
		? value.map((pattern, index) => [`${name}[${index}]`, pattern] as const)
		: [[name, value] as const],
);

/** Each case's time limit, in milliseconds. */
const LIMIT_MS = 50;

/** The fastest of three runs of `work`, in milliseconds; runs after one within `LIMIT_MS` change nothing, so none is made. */
function fastest(work: () => unknown): number {
	let took = Number.POSITIVE_INFINITY;
	for (let run = 0; run < 3 && took >= LIMIT_MS; run++) {
		const started = performance.now();
		work();
		took = Math.min(took, performance.now() - started);
	}
	return took;
}

/**
 * The literal runs a pattern's source spells, an escape or a class standing for one character of it: what text that
 * makes a pattern work hardest is made of. Groups, alternatives and lookarounds end a run.
 */
function fragments(source: string): string[] {
	const found = new Set<string>();
	let run = "";
	const end = () => {
		if (run) found.add(run);
		run = "";
	};
	for (let index = 0; index < source.length; index++) {
		const character = source[index]!;
		if (character === "\\") {
			const escaped = source[++index]!;
			if (escaped === "b" || escaped === "B") continue;
			run += { d: "1", D: "a", w: "a", W: "-", s: " ", S: "a", n: "\n", r: "\r", t: "\t" }[escaped] ?? escaped;
		} else if (character === "[") {
			// One character the class holds: its first, past a negation, else one it can't hold.
			let close = index + 1;
			if (source[close] === "^") close++;
			const first = source[close] === "\\" ? source[close + 1] : source[close];
			const negated = source[index + 1] === "^";
			while (close < source.length && (source[close] !== "]" || close === index + 1)) {
				close += source[close] === "\\" ? 2 : 1;
			}
			run += negated ? (first === "a" ? "b" : "a") : (first ?? "a");
			index = close;
		} else if (character === "(") {
			end();
			if (source[index + 1] === "?")
				index +=
					source[index + 2] === "<" && source[index + 3] !== "=" && source[index + 3] !== "!"
						? 2
						: source[index + 2] === "<"
							? 3
							: 2;
		} else if (character === ")" || character === "|") {
			end();
		} else if (character === "{") {
			index = source.indexOf("}", index);
		} else if ("*+?^$.".includes(character)) {
			if (character === ".") run += "a";
		} else {
			run += character;
		}
	}
	end();
	return [...found];
}

test("each redaction pattern runs in under 50 ms on a megabyte of its own fragments, alone, after another or before one", () => {
	const MB = 1_000_000;
	for (const [name, pattern] of patterns) {
		const parts = fragments(pattern.source);
		const repeated = (part: string) => part.repeat(Math.max(1, Math.min(500_000, Math.floor(MB / part.length))));
		const attacks = parts.flatMap((part) => [
			repeated(part),
			...parts.flatMap((other) => [other + repeated(part), repeated(part) + other]),
		]);
		for (const attack of attacks) {
			const took = fastest(() => (pattern.global ? attack.replace(pattern, "") : pattern.test(attack)));
			assert.ok(took < LIMIT_MS, `${name} took ${took.toFixed(1)} ms on ${JSON.stringify(attack.slice(0, 40))}…`);
		}
	}
});

test("redacting a megabyte of the worst input for each pattern takes well under 50 ms", () => {
	const MB = 1_000_000;
	const worst: Array<[string, string]> = [
		["scheme characters", "a-".repeat(MB / 2)],
		["dotted words", "foo-bar.".repeat(MB / 8)],
		["a URL with no user info", `http://${"a".repeat(MB)}`],
		["a URL's @ after its window", `http://${"a".repeat(MB)}@x`],
		["at-signs", `https://${"@".repeat(MB)}`],
		["Bearer words", "Bearer a ".repeat(MB / 9)],
		["a field name and spaces", `token${" ".repeat(MB)}`],
		["field after field", "api_key=".repeat(MB / 8)],
		["JWT headers", "eyJ".repeat(MB / 3)],
		["prefixed identifiers", `sk_${"a_".repeat(MB / 2)}a`],
		["private key starts", "-----BEGIN PRIVATE KEY-----".repeat(MB / 27)],
		["authorization words", "authorization ".repeat(MB / 14)],
		["authorization schemes", "authorization: custom-scheme ".repeat(MB / 29)],
		["names that almost end in a credential word", `%20${"a".repeat(50)}key `.repeat(MB / 57)],
		["URLs, plain and percent-encoded", `http://a${"%3A%2F%2Fa".repeat(MB / 10)}`],
		["double-encoded URLs", "%253A%252F%252F%2540".repeat(MB / 20)],
		// The review's fourth round: percent layers as long as the text, before a field and inside its value.
		["one escape encoded half a million times", `%${"25".repeat(MB / 2)}key=a`],
		["a value encoded half a million times", `key=%${"25".repeat(MB / 2)}20`],
		["escapes of escapes", "%2525".repeat(MB / 5)],
	];
	// The slowest here, at about 30 ms on a developer machine: a URL with user info every 12 characters.
	worst.push(["percent-encoded URLs with user info", "%3A%2F%2F%40".repeat(MB / 12)]);
	for (const [name, input] of worst) {
		const took = fastest(() => conciseError(input));
		assert.ok(took < LIMIT_MS, `${name}: ${took.toFixed(1)} ms`);
	}
});
