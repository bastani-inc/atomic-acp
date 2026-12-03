import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { conciseError, redactSecrets } from "../../src/acp/redact.js";

/** An error text a provider or proxy could send, and a credential of it that must never come out. */
type Case = { category: string; name: string; input: string; secret: string };

// The adversarial corpus from the review of #108: each input once bypassed an earlier version.
const cases: Case[] = [
	// 1. Split over lines / after first line / blank first line
	{
		category: "lines",
		name: "secret on line 2 after safe line 1 (conciseError drops line 2)",
		input: "502 Bad Gateway\nAuthorization: Basic dXNlcjpteXNlY3JldA==",
		secret: "dXNlcjpteXNlY3JldA==",
	},
	{
		category: "lines",
		name: "blank line 1 then secret on line 2",
		input: "\n\n401: sk-proj-secret1234567890",
		secret: "sk-proj-secret",
	},
	{
		category: "lines",
		name: "token split across newline (prefix <12 chars on line 1)",
		input: "Invalid key: sk-proj-abc12\n34567890abcdef",
		secret: "sk-proj-abc12",
	},
	{
		category: "lines",
		name: "Bearer split across newline",
		input: "Authorization: Bearer\neyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sig123456",
		secret: "eyJhbGciOi",
	},
	{
		category: "lines",
		name: "JSON field split across newline",
		input: '{"api_key":\n"mySecretApiKeyValue999"}',
		secret: "mySecretApiKeyValue999",
	},

	// 2. JSON escapes
	{
		category: "json-escape",
		name: "JSON-escaped quotes on api_key",
		input: '401: "{\\"api_key\\": \\"mySuperSecretKey999\\"}"',
		secret: "mySuperSecretKey999",
	},
	{
		category: "json-escape",
		name: "JSON-escaped quotes on token/password/secret",
		input: '401: "{\\"token\\":\\"tokSecret999\\",\\"password\\":\\"myPass999\\",\\"client_secret\\":\\"cliSec999\\"}"',
		secret: "tokSecret999",
	},
	{
		category: "json-escape",
		name: "JSON-escaped forward slashes in URL userinfo",
		input: '500: "https:\\/\\/alice:urlPass999@api.example.com\\/v1"',
		secret: "urlPass999",
	},
	{
		category: "json-escape",
		name: "JSON-escaped single-line PEM private key",
		input: '500: {"private_key": "-----BEGIN PRIVATE KEY-----\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC9secretKeyBody\\n-----END PRIVATE KEY-----"}',
		secret: "MIIEvQIBADAN",
	},
	{
		category: "json-escape",
		name: "JSON-escaped Bearer with escaped quote at end",
		input: '401: "{\\"Authorization\\": \\"Bearer mySecretWithoutDigits\\"}"',
		secret: "mySecretWithoutDigits",
	},

	// 3. URL-encoded
	{
		category: "url-encoded",
		name: "percent-encoded colon in URL userinfo",
		input: "fetch failed: https://alice%3AmyUrlSecret@example.com/v1",
		secret: "myUrlSecret",
	},
	{
		category: "url-encoded",
		name: "fully percent-encoded URL with userinfo",
		input: "redirect=https%3A%2F%2Falice%3AmyUrlSecret%40example.com%2Fv1",
		secret: "myUrlSecret",
	},
	{
		category: "url-encoded",
		name: "percent-encoded query string api_key%3D...",
		input: "redirect=https%3A%2F%2Fapi.example.com%2Fv1%3Fapi_key%3DmyEncodedSecret999%26x%3D1",
		secret: "myEncodedSecret999",
	},

	// 4. Query strings
	{
		category: "query-string",
		name: "Google/Gemini ?key= custom/short key",
		input: "400: GET https://generativelanguage.googleapis.com/v1/models?key=myCustomGeminiKey999&alt=sse",
		secret: "myCustomGeminiKey999",
	},
	{
		category: "query-string",
		name: "Query string &key= after another param",
		input: "400: GET https://api.example.com/v1?model=gemini&key=mySecondParamKey999",
		secret: "mySecondParamKey999",
	},
	{
		category: "query-string",
		name: "Query string ?api-key=",
		input: "401: GET https://api.example.com/v1?api-key=myHyphenKey999&v=1",
		secret: "myHyphenKey999",
	},
	{
		category: "query-string",
		name: "Query string &token=",
		input: "401: GET https://api.example.com/v1?a=1&token=myQueryToken999&b=2",
		secret: "myQueryToken999",
	},
	{
		category: "query-string",
		name: "Azure SAS ?sig= query parameter",
		input: "403: https://acct.blob.core.windows.net/c/b?sv=2022-11-02&sig=aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789%3D",
		secret: "aBcDeFgHiJkLmNoPqRsTuVwXyZ",
	},

	// 5. Basic & Bearer auth
	{
		category: "auth-header",
		name: "Basic auth base64 with NO digits (user:mysecret)",
		input: "401: Authorization: Basic dXNlcjpteXNlY3JldA==",
		secret: "dXNlcjpteXNlY3JldA==",
	},
	{
		category: "auth-header",
		name: "Basic auth base64 with NO digits (a:secret)",
		input: "407: Proxy-Authorization: Basic YTpzZWNyZXQ=",
		secret: "YTpzZWNyZXQ=",
	},
	{
		category: "auth-header",
		name: "Bearer token with NO digits",
		input: "401: Authorization: Bearer mySecretTokenWithoutDigits",
		secret: "mySecretTokenWithoutDigits",
	},
	{
		category: "auth-header",
		name: "Authorization header with non-Bearer scheme (Token / ApiKey / raw)",
		input: "401: Authorization: Token myRawAuthToken12345",
		secret: "myRawAuthToken12345",
	},
	{
		category: "auth-header",
		name: "cf-aig-authorization header with non-digit Bearer",
		input: "401: cf-aig-authorization: Bearer myCloudflareGatewayToken",
		secret: "myCloudflareGatewayToken",
	},
	{
		category: "auth-header",
		name: "token field with Bearer + non-digit value",
		input: "401: token: Bearer mySecretNoDigits",
		secret: "mySecretNoDigits",
	},

	// 6. AWS-style keys
	{
		category: "aws",
		name: "AWS AKIA access key",
		input: "403: Invalid key AKIAIOSFODNN7EXAMPLE",
		secret: "AKIAIOSFODNN7EXAMPLE",
	},
	{
		category: "aws",
		name: "AWS ASIA temporary key",
		input: "403: Expired key ASIAIOSFODNN7EXAMPLE",
		secret: "ASIAIOSFODNN7EXAMPLE",
	},
	{
		category: "aws",
		name: "AWS ABIA/APKA key prefix",
		input: "403: Invalid key ABIAIOSFODNN7EXAMPLE and APKA1234567890ABCDEF",
		secret: "ABIAIOSFODNN7EXAMPLE",
	},
	{
		category: "aws",
		name: "aws_secret_access_key=...",
		input: "403: aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
		secret: "wJalrXUtnFEMI",
	},
	{
		category: "aws",
		name: "AWS_SECRET_ACCESS_KEY=...",
		input: "403: AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
		secret: "wJalrXUtnFEMI",
	},
	{
		category: "aws",
		name: "camelCase secretAccessKey in JSON",
		input: '403: {"secretAccessKey": "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"}',
		secret: "wJalrXUtnFEMI",
	},
	{
		category: "aws",
		name: "aws_session_token=...",
		input: "403: aws_session_token=IQoJb3JpZ2luX2VjECoaCXVzLWVhc3QtMSJGsecretToken",
		secret: "IQoJb3JpZ2lu",
	},
	{
		category: "aws",
		name: "AWS SigV4 Signature header",
		input: "403: Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261203/us-east-1/bedrock/aws4_request, Signature=fe5f80f77d5fa3beca038a248ff027d0445342fe2855ddc963176630326f1024",
		secret: "fe5f80f77d5fa3beca038a",
	},

	// 7. Slack & Azure keys
	{
		category: "slack",
		name: "Slack bot token xoxb-",
		input: `401: invalid ${["xoxb", "1234567890-0987654321-abcdefABCDEF"].join("-")}`,
		secret: "xoxb-123456",
	},
	{
		category: "slack",
		name: "Slack app-level token xapp-",
		input: `401: invalid ${["xapp", "1-A0123456789-0123456789012-abcdef0123456789abcdef0123456789"].join("-")}`,
		secret: "xapp-1-A012345",
	},
	{
		category: "slack",
		name: "Slack rotation token xoxe.xoxp-",
		// Written in parts, so a secret scanner reading this file doesn't take the fake for a token.
		input: `401: invalid ${["xoxe.xoxp", "1-Mi0yLTEyMzQ1Njc4OTAtYWJjZGVm"].join("-")}`,
		secret: "xoxe.xoxp-1",
	},
	{
		category: "azure",
		name: "Azure Ocp-Apim-Subscription-Key header",
		input: "401: Ocp-Apim-Subscription-Key: 0123456789abcdef0123456789abcdef",
		secret: "0123456789abcdef",
	},
	{
		category: "azure",
		name: "Azure AZURE_OPENAI_API_KEY env var",
		input: "401: AZURE_OPENAI_API_KEY=0123456789abcdef0123456789abcdef",
		secret: "0123456789abcdef",
	},
	{
		category: "azure",
		name: "Azure Storage connection string AccountKey=",
		input: "403: DefaultEndpointsProtocol=https;AccountName=myacct;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;EndpointSuffix=core.windows.net",
		secret: "Eby8vdM02xNOcqFl",
	},
	{
		category: "azure",
		name: "Azure SharedAccessKey=",
		input: "401: Endpoint=sb://ns.servicebus.windows.net/;SharedAccessKeyName=Root;SharedAccessKey=AbCdEfGhIjKlMnOpQrStUvWxYz01234567890123456=",
		secret: "AbCdEfGhIjKlMnOp",
	},
	{
		category: "azure",
		name: "Azure Authorization: SharedKey",
		input: "403: Authorization: SharedKey myaccount:ctzMq410TV3wS7upTBcunJTDLEJwMAZuFPfr0mChooser=",
		secret: "ctzMq410TV3wS7up",
	},

	// 8. Private-key blocks
	{
		category: "private-key",
		name: "Multiline PEM private key block (direct)",
		input: "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC9secret\n-----END PRIVATE KEY-----",
		secret: "MIIEvQIBADAN",
	},
	{
		category: "private-key",
		name: "Single-line PEM private key block (no newlines / space-separated)",
		input: "bad cert: -----BEGIN RSA PRIVATE KEY----- MIIEowIBAAKCAQEA7secretKeyMaterialHere -----END RSA PRIVATE KEY-----",
		secret: "MIIEowIBAAKCAQEA7secret",
	},
	{
		category: "private-key",
		name: "OpenSSH private key single-line JSON escaped",
		input: '{"error":"-----BEGIN OPENSSH PRIVATE KEY-----\\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEsecretKeyData\\n-----END OPENSSH PRIVATE KEY-----"}',
		secret: "b3BlbnNzaC1rZXk",
	},

	// 9. camelCase JSON fields & prefixed env vars & Stripe/letter-only prefixed tokens
	{
		category: "other-fields",
		name: "camelCase accessToken / clientSecret / privateKey",
		input: '401: {"accessToken": "myAccessTok999", "clientSecret": "myClientSec999", "privateKey": "myPrivKey999"}',
		secret: "myAccessTok999",
	},
	{
		category: "other-fields",
		name: "OPENAI_API_KEY env var with non-sk value",
		input: "401: OPENAI_API_KEY=customGatewayKey999888777",
		secret: "customGatewayKey999888777",
	},
	{
		category: "other-fields",
		name: "sk_live_ all-letter segmented key bypassed by IDENTIFIER",
		input: "401: invalid key sk_live_abcdefgh_ijkl",
		secret: "sk_live_abcdefgh_ijkl",
	},
	{
		category: "other-fields",
		name: "x-goog-api-key header",
		input: "403: x-goog-api-key: myGoogleCustomKey999",
		secret: "myGoogleCustomKey999",
	},
	{
		category: "other-fields",
		name: "HuggingFace hf_ / Groq gsk_ / Perplexity pplx- / npm_ tokens",
		input: "401: bad token hf_abcdefghijklmnopqrstuvwxyz1234567890",
		secret: "hf_abcdefghijkl",
	},
];

test("every credential in the adversarial corpus is redacted, from the whole text and from its first line", () => {
	for (const { category, name, input, secret } of cases) {
		assert.ok(!redactSecrets(input).includes(secret), `${category}: ${name}: ${redactSecrets(input)}`);
		assert.ok(!conciseError(input).includes(secret), `${category}: ${name}: ${conciseError(input)}`);
	}
});

test("a URL keeps everything but its own user info, which ends before a quote, a comma or a bracket", () => {
	for (const text of [
		'{"url":"https://example.com","contact":"bob@example.com"}',
		"https://example.com/users/alice@example.com/profile",
		"https://example.com?email=alice@example.com",
		"https://example.com#alice@example.com",
		"see (https://example.com), then mail bob@example.com",
	]) {
		assert.equal(redactSecrets(text), text);
	}
	assert.equal(
		redactSecrets("https://a:1@h1.com/x and https://b:2@h2.com/y"),
		"https://[redacted]@h1.com/x and https://[redacted]@h2.com/y",
	);
});

test("a long first line is cut short at a whole character and a whole [redacted]", () => {
	for (let pad = 485; pad <= 502; pad++) {
		const line = conciseError(`${"a".repeat(pad)} sk-secret0123456789abcdef`);
		assert.ok(line.length <= 500, `${pad}`);
		assert.ok(!line.includes("[red") || line.includes("[redacted]"), `${pad}: ${line.slice(-16)}`);
		assert.ok(!/sk-|secret|012345/.test(line), `${pad}`);
	}
	const emoji = conciseError(`${"a".repeat(498)}🔥rest`);
	// No lone half of a surrogate pair: the emoji is kept whole or left out.
	assert.ok(
		!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emoji),
		JSON.stringify(emoji.slice(-4)),
	);
	assert.ok(emoji.endsWith("…"));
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
	];
	// The slowest here, at about 30 ms on a developer machine: a URL with user info every 12 characters.
	worst.push(["percent-encoded URLs with user info", "%3A%2F%2F%40".repeat(MB / 12)]);
	for (const [name, input] of worst) {
		// The fastest of three runs, so a pause of the test runner's own is not counted.
		let took = Number.POSITIVE_INFINITY;
		for (let run = 0; run < 3; run++) {
			const started = performance.now();
			conciseError(input);
			took = Math.min(took, performance.now() - started);
		}
		assert.ok(took < 50, `${name}: ${took.toFixed(1)} ms`);
	}
});
