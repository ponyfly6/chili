import { redactEnvDeep } from "./env.js";

/**
 * Credential masking for model-facing review payloads and classifier evidence
 * (design §9.5): one rule by JSON key name and by text shape, applied to tool
 * arguments, history and outputs alike. Human approval cards keep the exact
 * action; the plan digest and action keys still cover every original value.
 */
const SECRET_KEY = /authorization|cookie|token|secret|password|passwd|passphrase|api[-_]?key|apikey|private[-_]?key|access[-_]?key|credential|session[-_]?id|bearer/i;
const REDACTED = "[redacted]";

const TEXT_PATTERNS: ReadonlyArray<[RegExp, string | ((match: string, ...groups: string[]) => string)]> = [
  // PEM private keys (any algorithm).
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[redacted private key]"],
  // HTTP credential headers, in curl flags, logs or raw requests.
  [/\b((?:proxy-)?authorization|cookie|set-cookie|x-api-key|x-auth-token|api-key)(\s*[:=]\s*)[^\r\n"'`]+/gi, (_m, name, sep) => `${name}${sep}${REDACTED}`],
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g, (_m, scheme) => `${scheme} ${REDACTED}`],
  // key=value / key: value assignments of secret-looking names (env files, configs, `--password=…`).
  [/\b([A-Za-z0-9_.-]*(?:password|passwd|passphrase|secret|token|api[-_]?key|apikey|private[-_]?key|access[-_]?key)[A-Za-z0-9_.-]*)(\s*[=:]\s*)(["']?)[^\s"'`,;&|]{4,}\3/gi,
    (_m, name, sep, quote) => `${name}${sep}${quote}${REDACTED}${quote}`],
  // Command-line flags followed by their value (`--password hunter2`, `-p` is too ambiguous to touch).
  [/(--[A-Za-z0-9-]*(?:password|passwd|passphrase|secret|token|api-?key|private-?key|access-?key)[A-Za-z0-9-]*)(\s+)(["']?)[^\s"'`;&|]{4,}\3/gi,
    (_m, name, sep, quote) => `${name}${sep}${quote}${REDACTED}${quote}`],
  // Credentials embedded in URLs.
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, (_m, scheme) => `${scheme}${REDACTED}@`],
  // Well-known token formats.
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}\b/g, REDACTED],
  [/\bglpat-[A-Za-z0-9_-]{20,}\b/g, REDACTED],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, REDACTED],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, REDACTED],
];

export function isSecretKeyName(name: string): boolean {
  return SECRET_KEY.test(name);
}

/** Masks credential shapes inside free text. */
export function redactSecretText(text: string): string {
  let result = text;
  for (const [pattern, replacement] of TEXT_PATTERNS) {
    result = result.replace(pattern, replacement as (substring: string, ...args: string[]) => string);
  }
  return result;
}

/**
 * A copy with credential-named string values masked and credential shapes in
 * every string replaced. Numbers and booleans under such keys (for example
 * `max_tokens`) are kept.
 */
export function redactSecretsDeep<T>(value: T, depth = 0): T {
  if (typeof value === "string") return redactSecretText(value) as T;
  if (depth > 32 || !value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactSecretsDeep(item, depth + 1)) as T;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) => [key,
    isSecretKeyName(key) ? maskSecretValue(child, depth + 1) : redactSecretsDeep(child, depth + 1)])) as T;
}

function maskSecretValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") return value ? REDACTED : value;
  if (Array.isArray(value)) return value.map((item) => maskSecretValue(item, depth + 1));
  if (value && typeof value === "object" && depth <= 32) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) => [key, maskSecretValue(child, depth + 1)]));
  }
  return value;
}

/** The one masking rule for review-model payloads and classifier evidence: env overrides plus credentials. */
export function redactReviewEvidence<T>(value: T): T {
  return redactSecretsDeep(redactEnvDeep(value));
}
