import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { checkSync } from "recheck";
import { PATTERNS } from "../../src/acp/redact.js";

/** Every pattern redaction uses, by its name in `PATTERNS`. */
const patterns = Object.entries(PATTERNS).flatMap(([name, value]) =>
	Array.isArray(value)
		? value.map((pattern, index) => [`${name}[${index}]`, pattern] as const)
		: [[name, value] as const],
);

test("recheck finds every redaction pattern safe: none can take more than linear time on any text", () => {
	assert.ok(patterns.length >= 20, `${patterns.length} patterns`);
	for (const [name, pattern] of patterns) {
		const result = checkSync(pattern.source, pattern.flags, { timeout: 30_000 });
		assert.equal(
			result.status,
			"safe",
			`${name} (/${pattern.source}/${pattern.flags}): ${result.status} ${JSON.stringify(
				result.status === "vulnerable" ? { complexity: result.complexity, attack: result.attack.pattern } : result,
			)}`,
		);
	}
});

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
			// The fastest of up to three runs, so a pause of the runtime's own, such as collecting the
			// megabytes the attacks before it made, is not counted: a pattern slower than linear is slow
			// every time.
			let took = Number.POSITIVE_INFINITY;
			for (let run = 0; run < 3 && took >= 50; run++) {
				const started = performance.now();
				if (pattern.global) attack.replace(pattern, "");
				else pattern.test(attack);
				took = Math.min(took, performance.now() - started);
			}
			assert.ok(took < 50, `${name} took ${took.toFixed(1)} ms on ${JSON.stringify(attack.slice(0, 40))}…`);
		}
	}
});
