import type {
  CallContext,
  Capabilities,
  Content,
  ErrorCode,
  ModelEntry,
  NormalizedError,
  NormalizedRequest,
  ProviderAdapter,
  ToolCall,
} from "../types.js";
import { SwarmAdapterError } from "../types.js";
import { redactSecrets } from "../security.js";

export const CONSERVATIVE_CAPABILITIES: Capabilities = {
  context_window: 8192,
  max_output_tokens: 2048,
  tool_calling: false,
  parallel_tool_calls: false,
  structured_output: "none",
  vision: false,
  streaming: false,
  system_prompt: "emulated",
  supports_stop_sequences: false,
  token_counting: "local_estimate",
};

export function mergeCapabilities(base: Capabilities, entry: ModelEntry): Capabilities {
  return {
    ...base,
    ...(entry.context_window ? { context_window: entry.context_window } : {}),
    ...(entry.capabilities ?? {}),
  };
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateRequestTokens(req: NormalizedRequest): number {
  let chars = req.system?.length ?? 0;
  for (const m of req.messages) {
    for (const part of m.content) {
      if (part.type === "text") chars += part.text.length;
      else if (part.type === "tool_use") chars += JSON.stringify(part.input).length + part.name.length;
      else if (part.type === "image") chars += 1000; // rough token proxy
    }
  }
  if (req.tools) chars += JSON.stringify(req.tools).length;
  if (req.response_format?.schema) chars += JSON.stringify(req.response_format.schema).length;
  return Math.max(1, Math.ceil(chars / 4));
}

/** Anthropic charges this much of the input price to store a prompt for five minutes. */
export const CACHE_WRITE_RATE = 1.25;

/**
 * Whether caching this prompt on Anthropic can pay off. Only a tool loop sends
 * the same beginning again.
 */
export function cachesPrompt(req: NormalizedRequest): boolean {
  if (!req.tools?.length) return false;
  return req.tool_choice === "auto" || (typeof req.tool_choice === "object" && req.messages.some((m) => m.role === "tool"));
}

/** A token count from a provider, or nothing when it is missing, zero or invalid. */
export function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Local output-token estimate including tool-call overhead: tool-only
 * responses carry their payload in tool arguments, not in text, so estimating
 * text alone would account zero output for them.
 */
export function estimateOutputTokens(text: string, toolCalls: ToolCall[] = []): number {
  let chars = text.length;
  for (const tc of toolCalls) {
    chars += tc.name.length + JSON.stringify(tc.input ?? {}).length;
  }
  return chars > 0 ? Math.max(1, Math.ceil(chars / 4)) : 0;
}

/**
 * Explicit output cap for the wire request: the requested limit (request
 * params > entry params > provider default), clamped to the model's
 * max_output_tokens capability. Always returns a positive integer so adapters
 * never leave the provider's own (unreserved) default in effect.
 */
export function effectiveMaxOutputTokens(
  req: NormalizedRequest,
  entry: ModelEntry,
  caps: Capabilities,
  providerDefault: number
): number {
  const cap = Math.max(1, Math.floor(caps.max_output_tokens));
  const requested = req.params?.max_tokens ?? entry.params?.max_tokens ?? providerDefault;
  if (!Number.isFinite(requested) || requested <= 0) return cap;
  return Math.max(1, Math.min(Math.floor(requested), cap));
}

export function contentToPlainText(content: Content[]): string {
  return content
    .map((c) => {
      if (c.type === "text") return c.text;
      if (c.type === "tool_use") return `[tool_use:${c.name} ${JSON.stringify(c.input)}]`;
      return `[image:${c.media_type}]`;
    })
    .join("\n");
}

export function stripCodeFencesAndExtractJson(raw: string): string {
  let text = raw.trim();
  const fenceMatch = text.match(/^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  } else {
    const embeddedFence = text.match(/```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```/i);
    if (embeddedFence) {
      text = embeddedFence[1].trim();
    }
  }
  // If stray preamble remains, slice from first { or [ to matching last } or ]
  const firstObj = text.indexOf("{");
  const firstArr = text.indexOf("[");
  const start =
    firstObj === -1 ? firstArr : firstArr === -1 ? firstObj : Math.min(firstObj, firstArr);
  if (start > 0) {
    const endChar = text[start] === "{" ? "}" : "]";
    const end = text.lastIndexOf(endChar);
    if (end > start) {
      text = text.slice(start, end + 1);
    }
  }
  return text.trim();
}

export interface HttpError extends Error {
  status?: number;
  retryAfterMs?: number;
  bodyText?: string;
}

export async function httpJsonPost(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  ctx: Pick<CallContext, "timeout_ms" | "abort">,
  secretsToRedact: string[] = [],
  readStream?: (response: Response, maxBytes: number) => Promise<unknown>
): Promise<unknown> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(ctx.abort.reason ?? new Error("Aborted by caller"));
  if (ctx.abort.aborted) {
    throw new SwarmAdapterError({ code: "timeout", message: "Request aborted by caller", retryable: false });
  } else {
    ctx.abort.addEventListener("abort", onParentAbort, { once: true });
  }

  // A non-finite or non-positive timeout (bad limits config) must not turn
  // into setTimeout(NaN) => immediate spurious timeout; fall back to 120s.
  const timeoutMs = Number.isFinite(ctx.timeout_ms) && ctx.timeout_ms > 0 ? ctx.timeout_ms : 120_000;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, Math.max(50, timeoutMs));

  try {
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MB cap to prevent OOM
    const contentLength = Number(res.headers.get("content-length") ?? "0");
    if (contentLength > MAX_RESPONSE_BYTES) {
      void res.body?.cancel().catch(() => {});
      const err: HttpError = new Error(`Provider response exceeds max size (${MAX_RESPONSE_BYTES} bytes)`);
      err.status = res.status;
      throw err;
    }

    // Await here so the request timeout and abort handler remain active until EOF.
    if (res.ok && readStream) return await readStream(res, MAX_RESPONSE_BYTES);
    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let bytes = 0, rawText = "";
    while (reader) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes <= MAX_RESPONSE_BYTES) {
        rawText += decoder.decode(chunk.value, { stream: true });
        continue;
      }
      void reader.cancel().catch(() => {});
      const err: HttpError = new Error(`Provider response exceeds max size (${MAX_RESPONSE_BYTES} bytes)`);
      err.status = res.status;
      throw err;
    }
    rawText += decoder.decode();
    if (!res.ok) {
      const detail = redactSecrets(rawText, secretsToRedact).slice(0, 500);
      const err: HttpError = new Error(detail || `HTTP ${res.status}`);
      err.status = res.status;
      err.bodyText = detail;
      const retryAfter = res.headers.get("retry-after");
      if (retryAfter) {
        const secs = Number(retryAfter);
        if (!Number.isNaN(secs)) err.retryAfterMs = secs * 1000;
      }
      throw err;
    }

    if (!rawText.trim()) return {};
    try {
      return JSON.parse(rawText);
    } catch {
      const err: HttpError = new Error("Provider returned non-JSON response body");
      err.status = res.status;
      throw err;
    }
  } catch (e) {
    if (ctx.abort.aborted) {
      throw new SwarmAdapterError({ code: "timeout", message: "Request aborted by caller", retryable: false });
    }
    if (timedOut) {
      const err = new Error(`Timed out after ${timeoutMs}ms`);
      err.name = "TimeoutError";
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
    ctx.abort.removeEventListener("abort", onParentAbort);
  }
}

export function mapHttpError(err: unknown, secretsToRedact: string[] = []): NormalizedError {
  if (err instanceof SwarmAdapterError) {
    return {
      code: err.code,
      message: redactSecrets(err.message, secretsToRedact),
      retryable: err.retryable,
      retry_after_ms: err.retry_after_ms,
      provider_status: err.provider_status,
    };
  }
  const e = err as HttpError | undefined;
  const status = e?.status;
  const msg = redactSecrets(String(e?.message ?? "Unknown provider error"), secretsToRedact).slice(0, 400);
  const lower = msg.toLowerCase();

  if (e?.name === "TimeoutError" || lower.includes("timed out")) {
    return { code: "timeout", message: msg, retryable: true };
  }
  if (e?.name === "AbortError" || lower.includes("aborted")) {
    return { code: "timeout", message: "Request aborted", retryable: false };
  }
  if (status === 429 || lower.includes("rate limit") || lower.includes("quota")) {
    return { code: "rate_limit", message: msg, retryable: true, retry_after_ms: e?.retryAfterMs, provider_status: status };
  }
  if (status === 401 || status === 403 || lower.includes("invalid api key") || lower.includes("unauthorized") || lower.includes("forbidden")) {
    return { code: "auth_error", message: "Authentication failed (check api_key_env)", retryable: false, provider_status: status };
  }
  if (status === 404 || (lower.includes("model") && (lower.includes("not found") || lower.includes("does not exist")))) {
    return { code: "model_not_found", message: msg, retryable: false, provider_status: status };
  }
  if (lower.includes("context length") || lower.includes("maximum context") || lower.includes("too many tokens") || lower.includes("prompt is too long")) {
    return { code: "context_exceeded", message: msg, retryable: false, provider_status: status };
  }
  // A refused TCP connection is not a refusal by the model.
  if (!status && /econnrefused|connection refused/i.test(msg + " " + (e as NodeJS.ErrnoException)?.code)) {
    return { code: "server_error", message: msg, retryable: true };
  }
  if (lower.includes("content_filter") || lower.includes("safety") || lower.includes("blocked") || lower.includes("refused")) {
    return { code: "content_filtered", message: msg, retryable: false, provider_status: status };
  }
  if (status && status >= 500) {
    return { code: "server_error", message: msg, retryable: true, provider_status: status };
  }
  if (status === 400 || status === 422) {
    const code: ErrorCode = "invalid_request";
    return { code, message: msg, retryable: false, provider_status: status };
  }
  // Transport-level connection failures (no HTTP status) are transient provider
  // availability problems, not unclassifiable errors.
  if (
    lower.includes("fetch failed") ||
    lower.includes("econnreset") ||
    lower.includes("enotfound") ||
    lower.includes("eai_again") ||
    lower.includes("socket hang up")
  ) {
    return { code: "server_error", message: msg, retryable: true, provider_status: status };
  }
  return { code: "unknown", message: msg, retryable: true, provider_status: status };
}

export class AdapterRegistry {
  private adapters = new Map<string, ProviderAdapter>();

  register(adapter: ProviderAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(providerId: string): ProviderAdapter | undefined {
    return this.adapters.get(providerId);
  }

  destinationError(entry: ModelEntry): string | null {
    const policy = this.get(entry.provider)?.policy;
    if (policy) return policy.check(entry);
    return entry.api_key_env ? "This adapter does not support api_key_env." : null;
  }

  has(providerId: string): boolean {
    return this.adapters.has(providerId);
  }

  list(): string[] {
    return Array.from(this.adapters.keys()).sort();
  }
}
