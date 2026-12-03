/** What stands in for a credential an error message held. */
const REDACTED = "[redacted]";

/** The longest error message a prompt fails with, ellipsis included. */
const MAX_ERROR_LENGTH = 500;

/** What a prompt whose turn failed says when Atomic gave no words for it. */
export const TURN_FAILED = "Atomic's turn failed.";

/** Field names whose value is a credential, in JSON, a header, a query string or `name=value` text. */
const CREDENTIAL_FIELD =
	/(\b(?:x-api-key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|token|client[_-]?secret|secret|password|passwd|pwd|private[_-]?key)\b["']?\s*[:=]\s*["']?)(?!\[redacted\])[^\s"',;&}<>]+/gi;

/** A word that names something, such as `key_value_store_backend_config`, rather than holding a secret. */
const IDENTIFIER = /^[a-z]{1,12}(?:[-_][a-z]{1,12}){2,}$/i;

/** Token shapes with a well-known prefix: OpenAI and Anthropic, GitHub, Slack, AWS, JWTs and Google. */
const TOKEN_SHAPES = [
	/\bsk-[A-Za-z0-9_-]{12,}/g,
	/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,})/g,
	/\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
	/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
	/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]+/g,
	/\bAIza[0-9A-Za-z_-]{35}/g,
];

/** A token named by its prefix, such as `token_…` or `key-…`; one that is a code identifier stays. */
const PREFIXED_TOKEN = /\b(?:sk|pk|rk|api|key|tok|token|secret)[-_][\w-]{12,}/gi;

/**
 * `text` without what looks like a credential: the user info of a URL (up to the authority's last `@`), the
 * credentials of a `Bearer` or `Basic` authorization, the value of a credential field (`api_key`, `token=`,
 * `"password":` and the like), and tokens of well-known shapes (`sk-…`, `gh*_…`, `github_pat_…`, `xox*-…`, `AKIA…`,
 * JWTs, `AIza…`). Atomic passes a provider's error through as the provider worded it, which may echo the key it was
 * sent or the URL it was asked to reach.
 */
export function redactSecrets(text: string): string {
	let redacted = text
		.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi, `$1${REDACTED}@`)
		.replace(/\b(Bearer|Basic)\s+(?=[\w.~+/-]*\d)[\w.~+/-]+=*/gi, `$1 ${REDACTED}`)
		.replace(CREDENTIAL_FIELD, `$1${REDACTED}`);
	for (const shape of TOKEN_SHAPES) redacted = redacted.replace(shape, REDACTED);
	return redacted.replace(PREFIXED_TOKEN, (token) => (IDENTIFIER.test(token) ? token : REDACTED));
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
	if (!line) return TURN_FAILED;
	return line.length > MAX_ERROR_LENGTH ? `${line.slice(0, MAX_ERROR_LENGTH - 1)}…` : line;
}
