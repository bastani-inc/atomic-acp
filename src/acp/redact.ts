/** What stands in for a credential an error message held. */
const REDACTED = "[redacted]";

/** The longest error message a prompt fails with, ellipsis included. */
const MAX_ERROR_LENGTH = 500;

/** What a prompt whose turn failed says when Atomic gave no words for it. */
export const TURN_FAILED = "Atomic's turn failed.";

/*
 * Every pattern here runs in time linear in the text: each starts with a literal or at the start of a name, and no
 * unbounded run is followed by something it could give characters back to. A provider's error can be megabytes long.
 */

/** A private key block (PEM, OpenSSH, PGP), with real or escaped line breaks, up to its end or the text's. */
const PRIVATE_KEY =
	/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g;

/** How far past `://` user info is looked for. */
const AUTHORITY_WINDOW = 512;

/** What ends a URL's authority in text: whitespace, `/`, `?`, `#`, quotes, brackets, `,`, `\` and `&`. */
const AUTHORITY_END = new Set([..." \t\r\n/?#\"'<>()[]{},\\&"].map((character) => character.charCodeAt(0)));

/**
 * The credentials of an `Authorization` header (or `Proxy-Authorization`, `cf-aig-authorization` and the like) with
 * any scheme or none, as a header, a JSON field or an escaped one: group 1 is what stays before the credentials.
 */
const AUTHORIZATION =
	/(authorization\\?["']?[ \t]{0,10}[:=]\s{0,10}\\?["']?(?:[A-Za-z][\w-]{0,30}\s{1,10}(?=[^\s"'\\,)}\]<>]))?)(?!\[redacted\])[^\s"'\\,)}\]<>]+/gi;

/**
 * The value of a field whose name ends in a credential word, its separators and case aside (`api_key`,
 * `AWS_SECRET_ACCESS_KEY`, `secretAccessKey`, `x-goog-api-key`, `Ocp-Apim-Subscription-Key`, `?key=`, `sig=`,
 * `Signature=`, `AccountKey=`, `password`), in JSON (escaped or not), a header, a query string (also percent-encoded),
 * env text or a connection string. Group 1 is what stays before the value, which runs to a quote, a space or a
 * separator; a URL there is left to `redactUrlUserInfo`. A name starts only where no name character comes before it.
 */
const CREDENTIAL_FIELD =
	/((?<=^|[^A-Za-z0-9_.-]|%[0-9A-Fa-f]{2})[A-Za-z0-9_.-]{0,56}(?:token|secret|password|passwd|pwd|key|sig|signature|credentials?|auth|cookie)\\?["']?[ \t]{0,10}(?:[:=]|%3[Dd])\s{0,10}\\?["']?(?!(?:(?:Bearer|Basic|Token)\s{1,10})?\[redacted\]|[a-z][a-z0-9+.-]{0,31}:\/\/)(?:(?:Bearer|Basic|Token)\s{1,10})?)[^\s"'\\,;&?)}\]<>%=]+/gi;

/** Any of the words a credential field's name ends in. */
const CREDENTIAL_WORD = /token|secret|passw|pwd|key|sig|credential|auth|cookie/i;

/** A `Bearer` or `Basic` credential wherever it is, as a header's value or in prose. */
const SCHEME_CREDENTIAL = /\b(Bearer|Basic)\s{1,10}[A-Za-z0-9._~+/=-]{8,}/g;

/** Token shapes with a well-known prefix: OpenAI, Anthropic, Stripe, GitHub, GitLab, Slack, AWS, Google, Hugging Face and others, and JWTs. */
const TOKEN_SHAPES = [
	/\bsk-[A-Za-z0-9_-]{8,}/g,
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
];

/** A token named by its prefix, such as `token_…` or `key-…`; one that is a code identifier stays. */
const PREFIXED_TOKEN = /\b(?:sk|pk|rk|api|key|tok|token|secret)[-_][\w-]{12,}/gi;

/** A word that names something, such as `key_value_store_backend_config`, rather than holding a secret. */
const IDENTIFIER = /^[a-z]{1,12}(?:[-_][a-z]{1,12}){2,}$/i;

/** Where the user info of a URL whose authority starts at `start` ends (its last `@`), or -1 without one. */
function userInfoEnd(text: string, start: number, encoded: boolean): number {
	let at = -1;
	const end = Math.min(text.length, start + AUTHORITY_WINDOW);
	for (let index = start; index < end; index++) {
		const code = text.charCodeAt(index);
		// In a percent-encoded URL, `%40` is its `@`, and `%2F`, `%3F` and `%23` end its authority.
		if (encoded && code === 0x25) {
			const high = text.charCodeAt(index + 1);
			const low = text.charCodeAt(index + 2) | 0x20;
			if (high === 0x34 && low === 0x30) at = index;
			else if ((high === 0x32 || high === 0x33) && low === 0x66) break;
			else if (high === 0x32 && low === 0x33) break;
			index += 2;
			continue;
		}
		if (code === 0x40) at = index;
		else if (AUTHORITY_END.has(code)) break;
	}
	return at;
}

/** Whether `text` holds `%` and the two hex digits of `code` (upper case) at `index`, in either case. */
function escapeAt(text: string, index: number, code: string): boolean {
	return (
		text.charCodeAt(index) === 0x25 &&
		text.charCodeAt(index + 1) === code.charCodeAt(0) &&
		(text.charCodeAt(index + 2) & ~0x20) === code.charCodeAt(1)
	);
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
	return escapeAt(text, index, "3A") && escapeAt(text, index + 3, "2F") && escapeAt(text, index + 6, "2F") ? 9 : 0;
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
			const at = userInfoEnd(text, start, length === 9);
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
 * `text` without what looks like a credential: private key blocks, the user info of a URL, the credentials of an
 * `Authorization` header with any scheme, the value of a field whose name ends in a credential word, also
 * JSON-escaped or percent-encoded, `Bearer` and `Basic` credentials anywhere, and tokens of well-known shapes. Atomic
 * passes a provider's error through as the provider wrote it, which may echo the key it was sent or the URL it was
 * asked to reach. No list of shapes is complete, so this is defence in depth: a client should not send the text
 * anywhere beyond the machine.
 */
export function redactSecrets(text: string): string {
	let redacted = redactUrlUserInfo(text.replace(PRIVATE_KEY, REDACTED)).replace(AUTHORIZATION, `$1${REDACTED}`);
	// A field's name must hold a credential word: text with none is not searched for fields at all.
	if (CREDENTIAL_WORD.test(redacted)) redacted = redacted.replace(CREDENTIAL_FIELD, `$1${REDACTED}`);
	redacted = redacted.replace(SCHEME_CREDENTIAL, `$1 ${REDACTED}`);
	for (const shape of TOKEN_SHAPES) redacted = redacted.replace(shape, REDACTED);
	return redacted.replace(PREFIXED_TOKEN, (token) => (IDENTIFIER.test(token) ? token : REDACTED));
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
		.split(/\r?\n/)
		.map((text) => text.trim())
		.find(Boolean);
	return line ? cut(line) : TURN_FAILED;
}
