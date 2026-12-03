import assert from "node:assert/strict";
import test from "node:test";
import { conciseError, redactSecrets } from "../../src/acp/redact.js";

test("redactSecrets removes what a provider's error can echo back of a credential", () => {
	const cases: Array<[string, string]> = [
		// As a provider echoes the key it was sent, and an Authorization header (from a live 401).
		[
			'401: {"message":"Incorrect API key provided: sk-fake-secret-token-9999999999 (Authorization: Bearer gho_secretvalue1234567890abcdef)"}',
			'401: {"message":"Incorrect API key provided: [redacted] (Authorization: Bearer [redacted])"}',
		],
		// A base URL with credentials, as a fetch failure names it.
		[
			"Request cannot be constructed from a URL that includes credentials: http://alice:urlSecretPass999@127.0.0.1:4000/v1/chat/completions",
			"Request cannot be constructed from a URL that includes credentials: http://[redacted]@127.0.0.1:4000/v1/chat/completions",
		],
		["https://user:p@ss@example.com/path", "https://[redacted]@example.com/path"],
		["Authorization: Basic YWxpY2U6c2VjcmV0", "Authorization: Basic [redacted]"],
		["key sk-proj-AbCdEf0123456789xyz and sk-ant-api03-AAAAAAAAAAAAAAAA", "key [redacted] and [redacted]"],
		["token ghp_0123456789abcdefghij0123 or github_pat_11ABCDEFG0123456789_abcdef", "token [redacted] or [redacted]"],
		["slack xoxb-1234567890-0987654321-abcdefABCDEF", "slack [redacted]"],
		["aws AKIAIOSFODNN7EXAMPLE", "aws [redacted]"],
		["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N", "jwt [redacted]"],
		["google AIzaSyA-1234567890abcdefghijklmnopqrstu", "google [redacted]"],
		[
			'{"api_key": "abcdef0123456789", "password":"hunter2hunter2", "client_secret": "s3cr3t"}',
			'{"api_key": "[redacted]", "password":"[redacted]", "client_secret": "[redacted]"}',
		],
		["GET /v1?token=0123456789abcdef&x=1", "GET /v1?token=[redacted]&x=1"],
		["x-api-key: a1b2c3d4e5f6a7b8c9d0", "x-api-key: [redacted]"],
		// Words that only look like the names stay.
		["Provider rate limit reached (HTTP 429).", "Provider rate limit reached (HTTP 429)."],
		["max_tokens: 4096 exceeded; token count too high", "max_tokens: 4096 exceeded; token count too high"],
		["key_value_store_backend_config failed", "key_value_store_backend_config failed"],
	];
	for (const [given, expected] of cases) assert.equal(redactSecrets(given), expected, given);
});

test("conciseError keeps a redacted first line, cut short, or says the turn failed", () => {
	assert.equal(conciseError("Bad gateway\n  at fetch (node:internal)\n  at next"), "Bad gateway");
	assert.equal(conciseError("\n\n  Overloaded  \nretry later"), "Overloaded");
	assert.equal(conciseError("   "), "Atomic's turn failed.");
	assert.equal(conciseError(undefined), "Atomic's turn failed.");
	assert.equal(conciseError(42), "Atomic's turn failed.");
	const long = conciseError(`${"x".repeat(600)} sk-abcdefghijklmnop0123`);
	assert.equal(long.length, 500);
	assert.ok(long.endsWith("…"));
	// Redacted before it is cut, so a secret across the cut leaves none of itself.
	const across = conciseError(`${"y".repeat(490)} sk-abcdefghijklmnop0123456789`);
	assert.ok(!across.includes("sk-abc"), across);
});
