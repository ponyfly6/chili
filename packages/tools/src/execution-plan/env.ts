/**
 * Environment overrides on tool calls (design §6.1 card, §9.5 secrets).
 * Values whose names look like credentials are masked in events, cards and
 * model reviews; the action key still digests every exact value.
 */
const SENSITIVE_ENV_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|AUTH|COOKIE|CREDENTIAL|PRIVATE|SESSION|SIGNATURE|CERT|BEARER|DSN)/i;
const MAX_SHOWN_VALUE = 512;

/** Variables that change which program runs or what it loads before the command itself. */
const PROGRAM_RESOLUTION_NAMES = new Set([
  "PATH", "BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "IFS", "CDPATH", "PS4", "PROMPT_COMMAND", "HOME", "ZDOTDIR",
  "XDG_CONFIG_HOME", "NODE_OPTIONS", "NODE_PATH", "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME", "PERL5LIB", "PERL5OPT",
  "PERLLIB", "RUBYOPT", "RUBYLIB", "GEM_PATH", "GEM_HOME", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "CLASSPATH", "SHELL",
]);
const PROGRAM_RESOLUTION_PREFIXES = ["LD_", "DYLD_", "GIT_", "NPM_CONFIG_", "BUN_", "PNPM_", "YARN_", "BASH_FUNC_"];

export function isSensitiveEnvName(name: string): boolean {
  return SENSITIVE_ENV_NAME.test(name);
}

export function redactEnvValue(name: string, value: string): string {
  if (isSensitiveEnvName(name)) return "[redacted]";
  return value.length > MAX_SHOWN_VALUE ? `${value.slice(0, MAX_SHOWN_VALUE)}… [${value.length} chars]` : value;
}

export function redactEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).map(([name, value]) => [name, redactEnvValue(name, value)]));
}

/** A copy of a tool input whose top-level `env` values are masked by name; other inputs are returned unchanged. */
export function redactToolInputEnv(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const env = (input as { env?: unknown }).env;
  if (!env || typeof env !== "object" || Array.isArray(env)) return input;
  const masked = Object.fromEntries(Object.entries(env as Record<string, unknown>).map(([name, value]) =>
    [name, typeof value === "string" ? redactEnvValue(name, value) : "[redacted]"]));
  return { ...(input as Record<string, unknown>), env: masked };
}

/**
 * Masks credential-like values of every `env` object nested anywhere in review
 * evidence (tool calls in history, prepared actions). Other values are copied.
 */
export function redactEnvDeep<T>(value: T, depth = 0): T {
  if (depth > 32 || !value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactEnvDeep(item, depth + 1)) as T;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.entries(record).map(([key, child]) => [key,
    key === "env" && child && typeof child === "object" && !Array.isArray(child)
      ? Object.fromEntries(Object.entries(child as Record<string, unknown>).map(([name, item]) => [name, typeof item === "string" ? redactEnvValue(name, item) : "[redacted]"]))
      : redactEnvDeep(child, depth + 1)])) as T;
}

/** The first override that changes program resolution or startup code, if any. */
export function programResolutionOverride(env: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (!env) return undefined;
  return Object.keys(env).find((name) => {
    const upper = name.toUpperCase();
    return PROGRAM_RESOLUTION_NAMES.has(upper) || PROGRAM_RESOLUTION_PREFIXES.some((prefix) => upper.startsWith(prefix));
  });
}

/** Card lines for env overrides: every key, with credential-like values masked. */
export function envCardLines(env: Readonly<Record<string, string>> | undefined): string[] {
  return Object.entries(env ?? {}).sort(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => `[env] ${name}=${redactEnvValue(name, value)}`);
}
