import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { readApiKey, validateApiKeyEnvName, validateBaseUrl } from "../security.js";
import { SwarmAdapterError, type ModelEntry, type ValidationResult } from "../types.js";

export interface Credential {
  env: string;
  origin: string;
}

const defaults = new Map([
  ["anthropic", { env: "ANTHROPIC_API_KEY", url: "https://api.anthropic.com" }],
  ["google", { env: "GOOGLE_API_KEY", url: "https://generativelanguage.googleapis.com/v1beta" }],
  ["openai", { env: "OPENAI_API_KEY", url: "https://api.openai.com/v1" }],
]);

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8);
loopback.addAddress("::1", "ipv6");
const reserved = new BlockList();
for (const range of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "172.16.0.0/12",
  "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15",
  "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3",
]) {
  const [address, bits] = range.split("/");
  reserved.addSubnet(address, Number(bits));
}
reserved.addAddress("168.63.129.16"); // Azure platform virtual IP
reserved.addSubnet("2001::", 23, "ipv6");
reserved.addSubnet("2001:db8::", 32, "ipv6");
reserved.addSubnet("2002::", 16, "ipv6");
reserved.addSubnet("3fff::", 20, "ipv6");

function isLoopback(host: string): boolean {
  const family = isIP(host);
  return host === "localhost" || (family !== 0 && loopback.check(host, family === 6 ? "ipv6" : "ipv4"));
}

function internal(host: string): boolean {
  if (isIP(host) === 6) {
    // Only global unicast. Mapped loopback was handled by BlockList above.
    return !/^[23]/.test(host) || reserved.check(host, "ipv6");
  }
  if (isIP(host)) return reserved.check(host);
  return !host.includes(".") || /\.(internal|local|localhost|lan|home|home\.arpa)$/.test(host);
}

const denied = "Credential destination denied. Approve the exact api_key_env and HTTPS origin in the operator config (credentials or models).";
const privateHost = "Internal provider destination denied. Add the origin to models in the operator config.";

// Only for approved pairs, so a caller can't use it to discover what is set.
const missing = (env: string) => `Missing environment variable ${env}. Set it in the server's environment.`;

function endpoint(entry: ModelEntry) {
  const native = defaults.get(entry.provider);
  const env = entry.api_key_env ?? native?.env;
  const base = entry.base_url ?? native?.url;
  if (!base || typeof base !== "string") throw new Error("Provider requires a base_url.");
  const error = validateBaseUrl(base) || validateApiKeyEnvName(env);
  if (error) throw new Error(error);
  const url = new URL(base);
  const host = url.hostname.replace(/^\[|\]$|\.+$/g, "");
  if (url.hostname.endsWith("..")) throw new Error("Invalid provider hostname.");
  if (env === "" || (env && url.protocol !== "https:" && !isLoopback(host))) throw new Error(denied);
  return { env, url, host };
}

/** Snapshot operator grants once. Neither registration nor recovery can extend them. */
export class ProviderPolicy {
  private readonly pairs = new Set<string>();
  private readonly origins = new Set<string>();

  constructor(models: Record<string, ModelEntry> = {}, credentials: Credential[] = []) {
    for (const { env, url } of defaults.values()) this.pairs.add(env + " " + new URL(url).origin);
    for (const entry of Object.values(models)) {
      if (!defaults.has(entry.provider) && entry.provider !== "openai_compatible") continue;
      const { env, url } = endpoint(entry);
      this.origins.add(url.origin);
      if (env) this.pairs.add(env + " " + url.origin);
    }
    for (const { env, origin } of credentials) {
      if (!env || typeof env !== "string") throw new Error("credentials requires an env name.");
      const { url } = endpoint({ provider: "openai_compatible", api_key_env: env, base_url: origin });
      if (url.pathname !== "/" || url.search || url.hash) throw new Error("credentials requires an origin without a path, query or fragment.");
      this.origins.add(url.origin);
      this.pairs.add(env + " " + url.origin);
    }
  }

  private authorize(entry: ModelEntry) {
    const target = endpoint(entry);
    const { env, url, host } = target;
    if (env && !this.pairs.has(env + " " + url.origin)) throw new Error(denied);
    if (!env && !this.origins.has(url.origin) && !isLoopback(host) && internal(host)) throw new Error(privateHost);
    return target;
  }

  check(entry: ModelEntry): string | null {
    try {
      this.authorize(entry);
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  }

  validate(entry: ModelEntry): ValidationResult {
    const error = this.check(entry);
    if (error) return { ok: false, error };
    if (entry.params?.thinking_level && entry.provider !== "google") {
      return { ok: false, error: "params.thinking_level works only with the google and claude_code providers." };
    }
    const { env } = endpoint(entry);
    return env && !readApiKey(env) ? { ok: false, error: missing(env) } : { ok: true };
  }

  async request(entry: ModelEntry) {
    try {
      const { env, url, host } = this.authorize(entry);
      if (!env && !this.origins.has(url.origin) && !isIP(host) && !isLoopback(host)) {
        const answers = await lookup(url.hostname, { all: true });
        if (!answers.length || answers.some(({ address }) => isLoopback(address) || internal(address))) throw new Error(privateHost);
      }
      const key = readApiKey(env);
      if (env && !key) throw new Error(missing(env));
      // Append adapter paths only to the canonical URL that passed authorization.
      return { key: key ?? "", baseUrl: url.href.replace(/\/+$/, "") };
    } catch (error) {
      throw new SwarmAdapterError({ code: "auth_error", message: (error as Error).message, retryable: false });
    }
  }
}
