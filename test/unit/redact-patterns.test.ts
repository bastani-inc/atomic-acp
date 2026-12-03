import assert from "node:assert/strict";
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
