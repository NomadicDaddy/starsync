/**
 * Secret safety utilities — separate GitHub API authentication from Git
 * transport authentication, prevent credentials from leaking into output,
 * and validate that all repository origins are GitHub.com.
 *
 * API authentication uses GITHUB_TOKEN via Octokit (listing stars).
 * Git transport authentication uses system Git credentials (Git Credential
 * Manager, SSH keys). StarSync never embeds the API token in Git operations.
 */

// ── Embedded credential detection ──────────────────────────────────────────

import type { ArchiveHost } from './archive-host.ts';

import { quotedValueEnd, redactQuotedSecretFields } from './json-secret-fields.ts';

/** Matches user:password@ in an HTTPS URL. */
const EMBEDDED_USERPASS_RE = /(https?:\/\/)[^/@:]+:[^/@]+@/g;
/** Matches bare token@ in an HTTPS URL (no colon, just credentials before @). */
const EMBEDDED_TOKEN_RE = /(https?:\/\/)[^/@:]+@/g;

/**
 * Returns true when a URL contains embedded credentials
 * (user:password@ or token@ forms).
 */
export const hasEmbeddedCredentials = (url: string): boolean => {
	// Reset lastIndex because the /g flag is shared with replace() calls
	EMBEDDED_USERPASS_RE.lastIndex = 0;
	EMBEDDED_TOKEN_RE.lastIndex = 0;
	return EMBEDDED_USERPASS_RE.test(url) || EMBEDDED_TOKEN_RE.test(url);
};

/**
 * Strips embedded credentials from a URL so it can be safely printed.
 *
 *   https://user:token@github.com/owner/repo.git → https://github.com/owner/repo.git
 *   https://token@github.com/owner/repo.git       → https://github.com/owner/repo.git
 *   git@github.com:owner/repo.git                 → unchanged (SSH, no embedded password)
 */
export const sanitizeUrl = (url: string): string =>
	url.replace(EMBEDDED_USERPASS_RE, '$1').replace(EMBEDDED_TOKEN_RE, '$1');

/** Printed in place of an origin, or a part of one, that can't be shown safely. */
export const UNREADABLE_ORIGIN = '[unreadable origin]';

// The parts an origin may show: a host name (with a port for URL forms) and a path made of the
// characters owner and repository names use. Anything else, percent-escapes included, isn't shown.
const SAFE_HOST_RE = /^[a-z\d](?:[a-z\d.-]*[a-z\d])?(?::\d+)?$/i;
const SAFE_URL_PATH_RE = /^(?:\/[\w.~-]+)*\/?$/;
const SAFE_SCP_PATH_RE = /^[\w.~-]+(?:\/[\w.~-]+)*\/?$/;
// The SCP-like SSH form, user@host:path, with the user required: without it a Windows
// drive-relative path (C:Users/me/repo.git) would read as a one-letter host and print its path.
// The user is shown only when it's the conventional git.
const SCP_ORIGIN_RE = /^([^@/\s]+)@([^:/\s]+):(?!\/\/)(.*)$/;

const shownUser = (user: string): string => (user === 'git' ? 'git@' : '');

/** An HTTP, HTTPS or ssh:// origin's safe parts, or null. */
const formatUrlOrigin = (origin: string): null | string => {
	let parsed: URL;
	try {
		parsed = new URL(origin);
	} catch {
		return null;
	}
	if (!SAFE_HOST_RE.test(parsed.host) || !SAFE_URL_PATH_RE.test(parsed.pathname)) return null;
	const user = parsed.protocol === 'ssh:' ? shownUser(parsed.username) : '';
	return `${parsed.protocol}//${user}${parsed.host}${parsed.pathname}`;
};

/** A user@host:path origin's safe parts, with any query or fragment dropped, or null. */
const formatScpOrigin = (origin: string): null | string => {
	const [base = ''] = origin.split(/[?#]/, 1);
	const [, user = '', host = '', path = ''] = SCP_ORIGIN_RE.exec(base) ?? [];
	if (!SAFE_HOST_RE.test(host) || !SAFE_SCP_PATH_RE.test(path)) return null;
	return `${shownUser(user)}${host}:${path}`;
};

/**
 * An origin as a finding may print it, built only from parts that can be shown safely. HTTP,
 * HTTPS and ssh:// origins keep their scheme, host and path; git@host:path keeps its host and
 * path. Userinfo (other than SSH's conventional git user), query values and fragments are never
 * printed, since a credential can sit in any of them under any name. An origin whose host or path
 * can't be established from safe characters, or that is none of these forms, prints
 * UNREADABLE_ORIGIN. For printing only; repository identity is parsed from the origin itself.
 *
 *   https://user:token@github.com/owner/repo.git?access_token=x#y → https://github.com/owner/repo.git
 *   alice:secret@github.com:owner/repo.git?state=x                 → github.com:owner/repo.git
 *   git@github.com:owner/repo.git                                  → unchanged
 */
export const formatOriginForDiagnostic = (origin: string): string =>
	(/^(?:https?|ssh):\/\//i.test(origin) ? formatUrlOrigin(origin) : formatScpOrigin(origin)) ??
	UNREADABLE_ORIGIN;

// ── Secret redaction ────────────────────────────────────────────────────────

/** GitHub classic PAT prefixes: ghp_ (personal), gho_ (OAuth), ghs_ (server), ghu_ (user). */
const SECRET_PATTERNS = [
	/\bgh[opsu]_[A-Za-z0-9]{36,}\b/g,
	/\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
	/\bsk-(?:[A-Za-z0-9]+-)*[A-Za-z0-9_-]{20,}\b/g,
	/\b(?:A3T[A-Z0-9]|ABIA|ACCA|AGPA|AIDA|AIPA|AKIA|ANPA|ANVA|APKA|AROA|ASCA|ASIA)[A-Z0-9]{16}\b/g,
	/\bAIza[A-Za-z0-9_-]{35}\b/g,
];

// A quoted value, including one whose quotes are escaped because the text sits inside a JSON
// string. The bare forms below stop at a quote or backslash: credential values never contain
// either, and stopping there keeps a match from running past the end of the JSON string it sits
// in, which would swallow its closing quote and the fields after it.
const QUOTED_TEXT_VALUE = String.raw`"[^"\r\n]*"|'[^'\r\n]*'|\\+"[^"\\\r\n]*\\+"`;

const AUTHORIZATION_HEADER_RE = new RegExp(
	String.raw`(\bauthorization\s*:\s*)(?:${QUOTED_TEXT_VALUE}|[^\r\n"\\]+)`,
	'gi',
);
const AUTHORIZATION_VALUE_RE = new RegExp(
	String.raw`(\bauthorization\s*=\s*)(?:${QUOTED_TEXT_VALUE}|[^\s&#,;"\\]+)`,
	'gi',
);
const BEARER_TOKEN_RE = new RegExp(
	String.raw`(\bbearer\s+)(?:${QUOTED_TEXT_VALUE}|[^\s,;"\\]+)`,
	'gi',
);
// The lookaheads leave a JSON value the quoted-field pass already redacted, and a complete JSON
// true, false or null (one a delimiter or the end follows), as they are, so the JSON stays valid
// instead of losing a value's quotes or gaining an unquoted word. A credential that merely begins
// with one of those words is still redacted.
const GENERIC_SECRET_VALUE_RE = new RegExp(
	String.raw`((?:["']?)(?:(?:[A-Za-z0-9]+[-_])*(?:api[-_]?key|secret|token|password|passwd|pwd))["']?\s*(?:=|:)\s*)(?!"\[REDACTED\]")(?!(?:true|false|null)\s*(?:[,}\]]|$))(?:${QUOTED_TEXT_VALUE}|[^\s&#,;"\\]+)`,
	'gi',
);

/**
 * Sanitizes one JSON string literal by its decoded text, so escapes such as a tab or a newline
 * read as the characters they stand for and every rule sees the text a reader would. The literal
 * is re-encoded only when something was redacted; otherwise its original spelling is kept.
 */
const sanitizeStringLiteral = (raw: string): string => {
	let decoded: unknown;
	try {
		decoded = JSON.parse(raw);
	} catch {
		return raw;
	}
	if (typeof decoded !== 'string') return raw;
	const cleaned = sanitizeMessage(decoded);
	return cleaned === decoded ? raw : JSON.stringify(cleaned);
};

/**
 * Applies the whole sanitizer inside each top-level JSON string literal, which reaches JSON
 * nested inside a string level by level. The quote pattern is local because this recurses.
 */
const sanitizeStringLiterals = (message: string): string => {
	const quotes = /(?<!\\)"/g;
	let result = '';
	let copied = 0;
	for (let quote = quotes.exec(message); quote; quote = quotes.exec(message)) {
		const end = quotedValueEnd(message, quote.index + 1, 0);
		if (end >= message.length) break;
		const raw = message.slice(quote.index, end + 1);
		const cleaned = sanitizeStringLiteral(raw);
		if (cleaned !== raw) {
			result += message.slice(copied, quote.index) + cleaned;
			copied = end + 1;
		}
		quotes.lastIndex = end + 1;
	}
	return result + message.slice(copied);
};

/**
 * Sanitizes an error or log message by stripping credentials from URLs and
 * redacting quoted JSON secret fields, authorization headers, bearer tokens,
 * secret key-value pairs, and recognizable provider credentials, both in the
 * text as written and inside each JSON string literal by its decoded text.
 */
export const sanitizeMessage = (message: string): string => {
	let result = message.replace(EMBEDDED_USERPASS_RE, '$1').replace(EMBEDDED_TOKEN_RE, '$1');
	result = sanitizeStringLiterals(redactQuotedSecretFields(result))
		.replace(AUTHORIZATION_HEADER_RE, '$1[REDACTED]')
		.replace(AUTHORIZATION_VALUE_RE, '$1[REDACTED]')
		.replace(BEARER_TOKEN_RE, '$1[REDACTED]')
		.replace(GENERIC_SECRET_VALUE_RE, '$1[REDACTED]');
	for (const pattern of SECRET_PATTERNS) {
		result = result.replace(pattern, '[REDACTED]');
	}
	return result;
};

// ── GitHub.com host validation ──────────────────────────────────────────────

const GITHUB_COM_HOSTS = new Set(['github.com', 'www.github.com']);

/**
 * Parses the hostname from a Git remote URL (HTTPS or SSH format).
 *
 *   https://github.com/owner/repo.git → github.com
 *   git@github.com:owner/repo.git     → github.com
 *   https://git.internal.com/repo.git → git.internal.com
 */
export const extractHost = (url: string): null | string => {
	const https = url.match(/^https?:\/\/([^/]+)/);
	if (https?.[1]) return https[1].toLowerCase();
	const ssh = url.match(/^git@([^:]+):/);
	if (ssh?.[1]) return ssh[1].toLowerCase();
	const scp = url.match(/^ssh:\/\/git@([^/:]+)/);
	if (scp?.[1]) return scp[1].toLowerCase();
	return null;
};

/**
 * Returns true only if the URL points to GitHub.com (not GitHub Enterprise
 * Server or other hosts).
 */
export const isGitHubDotComUrl = (url: string): boolean => {
	const host = extractHost(url);
	return host !== null && GITHUB_COM_HOSTS.has(host);
};

export const isArchiveHostUrl = (url: string, host: ArchiveHost): boolean =>
	host === 'github.com' ? isGitHubDotComUrl(url) : extractHost(url) === host;

// ── Git auth error detection ────────────────────────────────────────────────

/** Pattern matching common Git authentication/authorization failure messages. */
const GIT_AUTH_ERROR_RE =
	/authentication failed|could not read username|terminal prompts? disabled|returned error: 40[13]|invalid username|permission denied \(.*\)\.|access denied/i;

/** Returns true when a Git error message indicates a credential or authorization problem. */
export const isGitAuthError = (message: string): boolean => GIT_AUTH_ERROR_RE.test(message);

// ── User-facing guidance ────────────────────────────────────────────────────

/**
 * Guidance shown when Git transport authentication fails or when embedded
 * credentials are detected in a remote URL.
 */
export const CREDENTIAL_GUIDANCE =
	'Configure Git Credential Manager (git config --global credential.helper manager) ' +
	'or SSH keys for Git access. StarSync does not embed the API token in Git operations.';
