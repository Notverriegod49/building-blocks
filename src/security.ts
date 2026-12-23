import type { ModelBindings, ModelEntry } from "./types.js";

const SECRET_PATTERNS = [
  /\b(?:gh[posru]_|github_pat_|glpat-|xox[a-z]-|gsk_|xai-|sk-)[\w-]{12,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /AIza[\w-]{20,}/g,
  /(?<![\w-])eyJ[\w-]+\.[\w-]+\.[\w-]+/g,
];

// An incomplete block loses only the key-like text after its header, so code
// that merely mentions the header survives. Advance past each match once.
function redactPem(text: string, keepLines = false): string {
  const begin = /-----BEGIN (?:[A-Z0-9 ]{1,32} )?PRIVATE KEY-----/g;
  const end = /-----END (?:[A-Z0-9 ]{1,32} )?PRIVATE KEY-----/g;
  const lines = (from: number, to: number) => keepLines ? text.slice(from, to).replace(/[^\n]/g, "") : "";
  let start = 0, result = "", tail: RegExpExecArray | null | undefined;
  for (let match; (match = begin.exec(text));) {
    // Search forward once per closing marker, so the whole scan stays linear.
    if (tail === undefined || (tail && tail.index < begin.lastIndex)) {
      end.lastIndex = begin.lastIndex;
      tail = end.exec(text);
    }
    result += text.slice(start, match.index) + "[REDACTED]";
    if (!tail) {
      const body = /[\w+/=\\\s,:-]*/y;
      body.lastIndex = begin.lastIndex;
      body.exec(text);
      start = begin.lastIndex = body.lastIndex;
    } else start = begin.lastIndex = end.lastIndex;
    result += lines(match.index, start);
  }
  return result + text.slice(start);
}

const registeredEnvVars = new Set<string>();

export function trackSecretEnvVar(envVar?: string | null): void {
  if (envVar && envVar.trim()) {
    registeredEnvVars.add(envVar.trim());
  }
}

export function looksLikeRawSecret(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^[A-Z][A-Z0-9_]{1,}$/.test(trimmed)) return false; // valid env var name
  return (
    trimmed.startsWith("sk-") ||
    trimmed.startsWith("AIza") ||
    trimmed.startsWith("gsk_") ||
    trimmed.startsWith("xai-") ||
    trimmed.length > 48
  );
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "fd00:ec2::254",
  "[fd00:ec2::254]",
  "100.100.100.200",
]);

export function validateSafeIdentifier(value: string, label: string): string | null {
  if (!value || !value.trim()) return `${label} must be non-empty.`;
  if (UNSAFE_KEYS.has(value)) return `${label} "${value}" is not allowed.`;
  return null;
}

export function validateBaseUrl(baseUrl?: string): string | null {
  if (!baseUrl) return null;
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return `Invalid base_url "${baseUrl}". Must be a valid http(s) URL.`;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `Invalid base_url scheme "${parsed.protocol}". Only http: and https: are allowed.`;
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    return `base_url host "${host}" is blocked (cloud metadata endpoint).`;
  }
  if (parsed.username || parsed.password) {
    return "base_url must not embed credentials. Use api_key_env instead.";
  }
  return null;
}

export function validateApiKeyEnvName(envVar?: string | null): string | null {
  if (envVar === undefined || envVar === null || envVar === "") return null;
  if (typeof envVar !== "string" || looksLikeRawSecret(envVar)) {
    return "api_key_env must be an environment variable NAME (e.g. OPENAI_API_KEY), never a raw secret key.";
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envVar)) {
    return `Invalid api_key_env name "${envVar}". Use standard identifier characters (e.g. ANTHROPIC_API_KEY).`;
  }
  return null;
}

export function readApiKey(envVar?: string | null): string | undefined {
  if (!envVar) return undefined;
  trackSecretEnvVar(envVar);
  const val = process.env[envVar];
  return val && val.trim().length > 0 ? val.trim() : undefined;
}

/** Current secret values and what replaces them. Reading process.env is slow, so batches read it once. */
function literalSecrets(): [string, string][] {
  const found: [string, string][] = [];
  for (const envName of registeredEnvVars) {
    const val = process.env[envName];
    if (val && val.length >= 6) found.push([val, `[REDACTED:${envName}]`]);
  }
  return found;
}

export function redactSecrets(input: string, extraSecrets: string[] = []): string {
  const literals = literalSecrets();
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) literals.push([secret, "[REDACTED]"]);
  }
  return redactText(input, literals);
}

/** Redact a source file without moving its lines, so reported line numbers stay right. */
export const redactSource = (text: string) => redactSecrets(redactPem(text, true));

// Checkpoints rescan mostly unchanged text. Remember text that no pattern
// matched, never text that held a secret. Literal values are always checked.
const MAX_CLEAN_CHARS = 8 * 1024 * 1024;
const clean = new Set<string>();
let cleanChars = 0;

function redactText(input: string, literals: [string, string][]): string {
  let out = input;
  for (const [value, replacement] of literals) {
    if (out.includes(value)) out = out.split(value).join(replacement);
  }
  if (clean.has(out)) return out;
  const redacted = redactPatterns(out);
  if (redacted === out && out.length <= MAX_CLEAN_CHARS / 8) {
    if (cleanChars + out.length > MAX_CLEAN_CHARS || clean.size >= 50_000) {
      clean.clear();
      cleanChars = 0;
    }
    clean.add(out);
    cleanChars += out.length;
  }
  return redacted;
}

function redactPatterns(text: string): string {
  let out = redactPem(text)
    .replace(/\bBearer\s+[\w.~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/(authorization["']?\s*[:=]\s*["']?Basic\s+)[\w+/=-]+/gi, "$1[REDACTED]")
    .replace(/(PASSWORD["']?\s*[:=]\s*["']?)[^\s"',]{4,}/g, "$1[REDACTED]")
    .replace(/(:\/\/[^:/@\s]*:)[^/@\s]+@/g, "$1[REDACTED]@")
    .replace(/((?:api[_-]?key|authorization|token|secret|secret_access_key)["']?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[\w.~+/-]{8,}=*(?![\w.~+/=(\-]))/gi,
      (_, prefix: string) => prefix + '"[REDACTED]"');
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "[REDACTED]");
  return out;
}

/** Redact before encoding or pagination. Keep distinct keys on collisions. */
export function redactData(value: unknown): unknown {
  return redactValue(value, literalSecrets());
}

const snapshotLiterals = new WeakMap<object, [string, string][]>();

/** Whether a snapshot was made with the current secrets. Text that was clean then may hold one that was set since. */
export function sameSecrets(snapshot: object, literals = literalSecrets()): boolean {
  const before = snapshotLiterals.get(snapshot);
  return before?.length === literals.length && before.every(([secret], i) => secret === literals[i][0]);
}

/**
 * Detached JSON tree for comparison across mutations, built during the redaction pass. Parts that did not
 * change since the previous snapshot are that snapshot's own objects, so a comparison can skip them.
 */
export function checkpointSnapshot(value: unknown, previous?: object): unknown {
  const literals = literalSecrets();
  const snapshot = previous && sameSecrets(previous, literals) ? snapshotSince(value, previous, literals) : redactValue(value, literals, true);
  if (snapshot && typeof snapshot === "object") snapshotLiterals.set(snapshot, literals);
  return snapshot;
}

/** The same tree as redactValue(value, literals, true), reusing unchanged parts of an earlier one. */
function snapshotSince(value: unknown, previous: unknown, literals: [string, string][]): unknown {
  // Equal text already went through these patterns and secrets.
  if (value === previous && typeof value !== "object") return value;
  if (typeof value === "string") return redactText(value, literals);
  if (!value || typeof value !== "object") return value;
  if (!previous || typeof previous !== "object" || Array.isArray(previous) !== Array.isArray(value)) return redactValue(value, literals, true);
  if (Array.isArray(value)) {
    const old = previous as unknown[];
    let result: unknown[] | undefined = value.length === old.length ? undefined : [];
    for (let i = 0; i < value.length; i++) {
      const item = snapshotSince(value[i], old[i], literals);
      if (!result && item !== old[i]) result = old.slice(0, i);
      result?.push(item);
    }
    return result ?? old;
  }
  const old = previous as Record<string, unknown>;
  const names: string[] = [], items: unknown[] = [];
  let changed = false;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    // Renamed keys can collide, which needs the full pass.
    if (redactText(key, literals) !== key) return redactValue(value, literals, true);
    const raw = (value as Record<string, unknown>)[key];
    if (raw === undefined) continue;
    const item = typeof raw === "string" && isSecretKey(key) ? "[REDACTED]" : snapshotSince(raw, old[key], literals);
    if (item !== old[key]) changed = true;
    names.push(key);
    items.push(item);
  }
  if (!changed) {
    let count = 0;
    for (const _ in old) count++;
    if (count === names.length) return old;
  }
  const result: Record<string, unknown> = Object.create(null);
  for (let i = 0; i < names.length; i++) result[names[i]] = items[i];
  return result;
}

const isSecretKey = (key: string) => /^(?:api[_-]?key|authorization|token|secret|(?:\w+_)?secret_access_key)$/i.test(key);

function redactValue(value: unknown, literals: [string, string][], snapshot = false): unknown {
  if (typeof value === "string") return redactText(value, literals);
  if (Array.isArray(value)) {
    const safe = value.map(item => redactValue(item, literals, snapshot));
    return !snapshot && safe.every((item, i) => item === value[i]) ? value : safe;
  }
  if (!value || typeof value !== "object") return value;
  const result: Record<string, unknown> = Object.create(null);
  let changed = false;
  let counts: Map<string, number> | undefined;
  let omitted: string[] | undefined;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const item = (value as Record<string, unknown>)[key];
    const base = redactText(key, literals);
    let name = base;
    while (Object.hasOwn(result, name)) {
      counts ??= new Map();
      const n = (counts.get(base) ?? 0) + 1;
      counts.set(base, n);
      name = base + n;
    }
    result[name] = typeof item === "string" && isSecretKey(key)
      ? "[REDACTED]" : redactValue(item, literals, snapshot);
    if (snapshot && item === undefined) (omitted ??= []).push(name);
    if (name !== key || item !== result[name]) changed = true;
  }
  // Preserve collision numbering until all redacted keys have been assigned.
  if (omitted) for (const key of omitted) delete result[key];
  return snapshot || changed ? result : value;
}

export function sanitizeModelEntryForDisplay(entry: ModelEntry): ModelEntry {
  const copy: ModelEntry = { ...entry };
  // Never include resolved secret values; only expose whether env var is configured.
  return copy;
}

/**
 * Builds the provider data-disclosure map returned at swarm_init (MODEL_ROUTING.md §10),
 * showing which providers will receive data from which tiers/teams/roles.
 */
export function buildDataDisclosure(
  models: Record<string, ModelEntry>,
  bindings: ModelBindings,
  pool?: string[],
  /** Where else calls can go: the full route of an alias, and models that hints or reviews may pick. */
  other: { route?: (alias: string) => string[]; hints?: [role: string, alias: string][]; reviewers?: string[]; overrides?: string[] } = {}
): Record<string, string[]> {
  const disclosure: Record<string, Set<string>> = {};

  const add = (alias: string | undefined, label: string, follow = true): void => {
    if (!alias) return;
    if (other.route && follow) {
      for (const next of other.route(alias)) if (next !== alias) add(next, `${label}:fallback`, false);
    }
    const entry = models[alias];
    if (!entry) return;
    const providerKey =
      entry.provider === "openai_compatible" && entry.base_url
        ? `${entry.provider} (${entry.base_url})`
        : entry.provider;
    if (!disclosure[providerKey]) disclosure[providerKey] = new Set();
    disclosure[providerKey].add(`${label} [${alias}]`);
  };

  add(bindings.tiers.orchestrator ?? "host", "tier:orchestrator");
  add(bindings.tiers.team_lead ?? "host", "tier:team_lead");
  add(bindings.tiers.specialist, "tier:specialist");

  for (const [teamId, tb] of Object.entries(bindings.teams ?? {})) {
    add(tb.team_lead, `team:${teamId}:lead`);
    add(tb.specialist, `team:${teamId}:specialist`);
  }

  for (const [roleId, alias] of Object.entries(bindings.roles ?? {})) {
    add(alias, `role:${roleId}`);
  }

  for (const alias of pool ?? []) {
    add(alias, "assisted_pool");
  }

  for (const [role, alias] of other.hints ?? []) add(alias, `role:${role}:hint`);
  for (const alias of other.overrides ?? []) add(alias, "task_override");
  for (const alias of other.reviewers ?? []) add(alias, "reviewer");

  const result: Record<string, string[]> = {};
  for (const [provider, labels] of Object.entries(disclosure)) {
    result[provider] = Array.from(labels).sort();
  }
  return result;
}
