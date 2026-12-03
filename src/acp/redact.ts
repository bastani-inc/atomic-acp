/** What stands in for a credential an error message held. */
const REDACTED = "[redacted]";

/** The longest error message a prompt fails with, ellipsis included. */
const MAX_ERROR_LENGTH = 500;

/** What a prompt whose turn failed says when Atomic gave no words for it. */
export const TURN_FAILED = "Atomic's turn failed.";

/** How many layers of percent-encoding over percent-encoding are decoded before redacting. */
const PERCENT_LAYERS = 3;

/** How far past `://` user info is looked for: far enough for an OAuth token as a URL's password. */
const AUTHORITY_WINDOW = 4096;

/** What ends a URL's authority in text: whitespace, `/`, `?`, `#`, quotes, brackets, `,`, `\` and `&`. */
const AUTHORITY_END = new Set([..." \t\r\n/?#\"'<>()[]{},\\&"].map((character) => character.charCodeAt(0)));

/**
 * Every regular expression redaction uses, and nothing else does: `test/unit/redact-patterns.test.ts` checks each is
 * linear in the text with `recheck`, and times it on a megabyte of its own fragments. A provider's error can be
 * megabytes long, so none may give characters back to an unbounded run; repetition that could, such as of percent
 * layers, is a loop in code instead.
 */
export const PATTERNS = {
	/** A `%25` that encodes the `%` of another percent escape: one layer of percent-encoding over another. */
	percentLayer: /%25(?=[0-9A-Fa-f]{2})/g,
	/** A private key block (PEM, OpenSSH, PGP), with real or escaped line breaks, up to its end or the text's. */
	privateKey:
		/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/gi,
	/**
	 * The credentials of an `Authorization` header (or `Proxy-Authorization`, `cf-aig-authorization` and the like) with
	 * any scheme or none, as a header, a JSON field or an escaped one, escapes inside them included: group 1 is what
	 * stays before the credentials.
	 */
	authorization:
		/(authorization(?:\\{0,3}["'])?[^\S\r\n]{0,10}[:=]\s{0,10}(?:\\{0,3}["'])?(?!(?:[A-Za-z][\w-]{0,30}\s{1,32})?\[redacted\])(?:[A-Za-z][\w-]{0,30}\s{1,32}(?=[^\s"'\\,)}\]<>]))?)(?!\\{1,3}["'])(?:[^\s"'\\,)}\]<>]|\\[^"'\s])+/gi,
	/**
	 * The value of a field whose name ends in a credential word, its separators and case aside (`api_key`,
	 * `AWS_SECRET_ACCESS_KEY`, `secretAccessKey`, `x-goog-api-key`, `Ocp-Apim-Subscription-Key`, `?key=`, `sig=`,
	 * `Signature=`, `AccountKey=`, `Cookie`, `password`), in JSON (escaped once or twice or not), a header, a query string
	 * (percent-encoded or not), env text or a connection string. Group 1 is what stays before the value, which runs to a
	 * quote, a space or a separator: `=`, a percent escape other than a space's, `#`'s or `&`'s, and an escape are part
	 * of it, as in a cookie, a SAS signature or a JSON-escaped key, but a value never starts with an escaped quote, so a
	 * value redacted once is redacted no more. A URL there is left to `redactUrlUserInfo`. A name starts only where no
	 * name character comes before it.
	 */
	credentialField:
		/((?<=^|[^A-Za-z0-9_.-]|%[0-9A-Fa-f]{2})[A-Za-z0-9_.-]{0,128}(?:token|secret|password|passwd|pwd|key|sig|signature|credentials?|auth|cookie)(?:\\{0,3}["'])?[^\S\r\n]{0,10}(?:[:=]|%3[Dd])\s{0,10}(?:\\{0,3}["'])?(?!(?:(?:Bearer|Basic|Token)\s{1,32})?\[redacted\]|[a-z][a-z0-9+.-]{0,31}:\/\/)(?:(?:Bearer|Basic|Token)\s{1,32})?)(?!\\{1,3}["'])(?:[^\s"'\\,;&?)}\]<>%]|%(?!20|23|26)[0-9A-Fa-f]{2}|\\[^"'\s])+/gi,
	/** Any of the words a credential field's name ends in. */
	credentialWord: /token|secret|passw|pwd|key|sig|credential|auth|cookie/i,
	/**
	 * A `Bearer` or `Basic` credential wherever it is and however cased, as a header's value or in prose; a word of
	 * lower-case letters after it, as in "basic authentication", is prose.
	 */
	schemeCredential:
		/\b([Bb][Ee][Aa][Rr][Ee][Rr]|[Bb][Aa][Ss][Ii][Cc])\s{1,32}(?![a-z]+(?![A-Za-z0-9._~+/=-]))[A-Za-z0-9._~+/=-]{8,}/g,
	/** Token shapes with a well-known prefix: OpenAI, Anthropic, Stripe, GitHub, GitLab, Slack, AWS, Google, Hugging Face and others, and JWTs. */
	tokenShapes: [
		/\bsk-[A-Za-z0-9_-]{8,}/gi,
		/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9_]{4,}/g,
		/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,})/g,
		/\bglpat-[A-Za-z0-9_-]{16,}/g,
		/\bxox[a-z](?:\.xox[a-z])?-[A-Za-z0-9-]{8,}/g,
		/\bxapp-[A-Za-z0-9-]{10,}/g,
		/\b(?:AKIA|ASIA|ABIA|ACCA|APKA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)[0-9A-Z]{16}\b/g,
		/\bAIza[0-9A-Za-z_-]{35}/g,
		/\b(?:hf|gsk|npm)_[A-Za-z0-9]{20,}/g,
		/\bpplx-[A-Za-z0-9]{20,}/g,
		// A JWT's header is base64 JSON: `eyJ` and what follows, with its other parts.
		/\beyJ[\w-]{16,}(?:\.[\w-]*)*/g,
	],
	/** A token named by its prefix, such as `token_…` or `key-…`; one that is a code identifier stays. */
	prefixedToken: /\b(?:sk|pk|rk|api|key|tok|token|secret)[-_][\w-]{12,}/gi,
	/** A word that names something, such as `key_value_store_backend_config`, rather than holding a secret. */
	identifier: /^[a-z]{1,12}(?:[-_][a-z]{1,12}){2,}$/i,
	/** A line break, which ends the first line of a message. */
	lineBreak: /\r?\n/,
};

/** The bytes of `://`, as a percent-encoded separator spells them. */
const SEPARATOR_BYTES = [0x3a, 0x2f, 0x2f];

/** The value of the hex digit with character code `code`, or -1. */
function hex(code: number): number {
	if (code >= 0x30 && code <= 0x39) return code - 0x30;
	const lower = code | 0x20;
	return lower >= 0x61 && lower <= 0x66 ? lower - 0x57 : -1;
}

/** The byte the percent escape at `index` of `text` stands for, or -1 where none starts. */
function escapeAt(text: string, index: number): number {
	if (text.charCodeAt(index) !== 0x25) return -1;
	const high = hex(text.charCodeAt(index + 1));
	const low = hex(text.charCodeAt(index + 2));
	return high === -1 || low === -1 ? -1 : high * 16 + low;
}

/** Where the user info of a URL whose authority starts at `start` ends (its last `@`), or -1 without one. */
function userInfoEnd(text: string, start: number, encoded: boolean): number {
	let at = -1;
	const end = Math.min(text.length, start + AUTHORITY_WINDOW);
	for (let index = start; index < end; index++) {
		const code = text.charCodeAt(index);
		// In a percent-encoded URL, `%40` is its `@`, and `%2F`, `%3F` and `%23` end its authority.
		const byte = encoded && code === 0x25 ? escapeAt(text, index) : -1;
		if (byte !== -1) {
			if (byte === 0x40) at = index;
			else if (byte === 0x2f || byte === 0x3f || byte === 0x23) break;
			index += 2;
			continue;
		}
		if (code === 0x40) at = index;
		else if (AUTHORITY_END.has(code)) break;
	}
	return at;
}

/**
 * The length of the URL scheme separator at `index` of `text` (`://`, JSON-escaped `:\/\/`, or percent-encoded
 * `%3A%2F%2F`), or 0 for none.
 */
function separatorAt(text: string, index: number): number {
	if (text.charCodeAt(index) === 0x3a) {
		if (text.startsWith("//", index + 1)) return 3;
		if (text.startsWith("\\/\\/", index + 1)) return 5;
		return 0;
	}
	for (const [position, byte] of SEPARATOR_BYTES.entries()) {
		if (escapeAt(text, index + 3 * position) !== byte) return 0;
	}
	return 9;
}

/** `text` without the user info of any URL in it, as written, JSON-escaped or percent-encoded. */
function redactUrlUserInfo(text: string): string {
	const parts: string[] = [];
	let copied = 0;
	let colon = text.indexOf(":");
	let percent = text.indexOf("%");
	while (colon !== -1 || percent !== -1) {
		const index = colon === -1 ? percent : percent === -1 ? colon : Math.min(colon, percent);
		const length = separatorAt(text, index);
		let next = index + 1;
		if (length) {
			const start = index + length;
			const at = userInfoEnd(text, start, text.charCodeAt(index) === 0x25);
			if (at !== -1) {
				parts.push(text.slice(copied, start), REDACTED);
				copied = at;
				next = at;
			}
		}
		if (colon !== -1 && colon < next) colon = text.indexOf(":", next);
		if (percent !== -1 && percent < next) percent = text.indexOf("%", next);
	}
	return parts.length ? parts.join("") + text.slice(copied) : text;
}

/**
 * `text` with up to `PERCENT_LAYERS` layers of percent-encoding over percent-encoding decoded (`%2540` to `%40`), one
 * layer at a time until none is left, so the patterns read every escape as encoded once.
 */
function percentEncodedOnce(text: string): string {
	let decoded = text;
	for (let layer = 0; layer < PERCENT_LAYERS; layer++) {
		const next = decoded.replace(PATTERNS.percentLayer, "%");
		if (next === decoded) break;
		decoded = next;
	}
	return decoded;
}

/**
 * `text` without what looks like a credential: private key blocks, the user info of a URL, the credentials of an
 * `Authorization` header with any scheme, the value of a field whose name ends in a credential word, also
 * JSON-escaped or percent-encoded, `Bearer` and `Basic` credentials anywhere, and tokens of well-known shapes. Atomic
 * passes a provider's error through as the provider wrote it, which may echo the key it was sent or the URL it was
 * asked to reach. Text percent-encoded more than once comes back encoded once, the redactions made in it. No list of
 * shapes is complete, so this is defence in depth: a client should not send the text anywhere beyond the machine.
 */
export function redactSecrets(text: string): string {
	let redacted = redactUrlUserInfo(percentEncodedOnce(text).replace(PATTERNS.privateKey, REDACTED)).replace(
		PATTERNS.authorization,
		`$1${REDACTED}`,
	);
	// A field's name must hold a credential word: text with none is not searched for fields at all.
	if (PATTERNS.credentialWord.test(redacted)) {
		redacted = redacted.replace(PATTERNS.credentialField, `$1${REDACTED}`);
	}
	redacted = redacted.replace(PATTERNS.schemeCredential, `$1 ${REDACTED}`);
	for (const shape of PATTERNS.tokenShapes) redacted = redacted.replace(shape, REDACTED);
	return redacted.replace(PATTERNS.prefixedToken, (token) => (PATTERNS.identifier.test(token) ? token : REDACTED));
}

/** `line` cut to `MAX_ERROR_LENGTH` with an ellipsis, never inside a `[redacted]` or a surrogate pair. */
function cut(line: string): string {
	if (line.length <= MAX_ERROR_LENGTH) return line;
	let end = MAX_ERROR_LENGTH - 1;
	const marker = line.lastIndexOf(REDACTED, end - 1);
	if (marker !== -1 && marker + REDACTED.length > end) end = marker;
	const code = line.charCodeAt(end - 1);
	if (code >= 0xd800 && code <= 0xdbff) end -= 1;
	return `${line.slice(0, end).trimEnd()}…`;
}

/**
 * Atomic's words for a failed turn as a prompt fails with them: credentials redacted, then the first line that says
 * anything, trimmed and cut to `MAX_ERROR_LENGTH`. Without words, `TURN_FAILED`.
 */
export function conciseError(words: unknown): string {
	if (typeof words !== "string") return TURN_FAILED;
	const line = redactSecrets(words)
		.split(PATTERNS.lineBreak)
		.map((text) => text.trim())
		.find(Boolean);
	return line ? cut(line) : TURN_FAILED;
}
