import type {
  CallContext,
  Capabilities,
  ModelEntry,
  NormalizedError,
  NormalizedRequest,
  NormalizedResponse,
  ProviderAdapter,
  ToolCall,
  ValidationResult,
} from "../types.js";
import { SwarmAdapterError } from "../types.js";
import { readOpenAiEvents } from "./openai-events.js";
import { readApiKey } from "../security.js";
import {
  contentToPlainText,
  effectiveMaxOutputTokens,
  estimateOutputTokens,
  estimateRequestTokens,
  httpJsonPost,
  mapHttpError,
  mergeCapabilities,
} from "./base.js";

const DEFAULT_OPENAI_CAPS: Capabilities = {
  context_window: 128000,
  max_output_tokens: 16384,
  tool_calling: true,
  parallel_tool_calls: true,
  structured_output: "native_schema",
  vision: true,
  // Streaming transport is opt-in. complete() returns one validated response.
  streaming: false,
  system_prompt: "native",
  supports_stop_sequences: true,
  token_counting: "local_estimate",
};

export async function runOpenAiChatCompletion(
  providerId: string,
  baseUrl: string,
  apiKey: string | undefined,
  req: NormalizedRequest,
  entry: ModelEntry,
  ctx: CallContext,
  caps: Capabilities
): Promise<NormalizedResponse> {
  const started = Date.now();
  const messages: Array<Record<string, unknown>> = [];

  if (req.system && caps.system_prompt === "native") {
    messages.push({ role: "system", content: req.system });
  }

  for (let i = 0; i < req.messages.length; i++) {
    const m = req.messages[i];
    if (m.role === "tool") {
      messages.push({
        role: "tool",
        tool_call_id: m.tool_call_id,
        content: contentToPlainText(m.content),
      });
      continue;
    }

    if (m.role === "assistant") {
      const toolUses = m.content.filter((c) => c.type === "tool_use");
      const textOnly = m.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
      const msg: Record<string, unknown> = { role: "assistant", content: textOnly || null };
      if (toolUses.length > 0) {
        msg.tool_calls = toolUses.map((tu) => ({
          id: tu.id,
          type: "function",
          function: { name: tu.name, arguments: JSON.stringify(tu.input) },
        }));
      }
      messages.push(msg);
      continue;
    }

    const prefix = i === 0 && req.system && caps.system_prompt === "emulated" ? `${req.system}\n\n` : "";
    const hasImages = m.content.some((c) => c.type === "image");
    if (!hasImages) {
      messages.push({ role: "user", content: prefix + contentToPlainText(m.content) });
    } else {
      const parts: Array<Record<string, unknown>> = [];
      if (prefix) parts.push({ type: "text", text: prefix });
      for (const p of m.content) {
        if (p.type === "text") parts.push({ type: "text", text: p.text });
        else if (p.type === "image") {
          parts.push({ type: "image_url", image_url: { url: `data:${p.media_type};base64,${p.data_base64}` } });
        }
      }
      messages.push({ role: "user", content: parts });
    }
  }

  const body: Record<string, unknown> = {
    model: entry.model,
    messages,
  };

  // Always send an explicit, capability-clamped output cap so the provider's
  // own default can never exceed what the budget reservation covers.
  body.max_tokens = effectiveMaxOutputTokens(req, entry, caps, caps.max_output_tokens);
  const temp = req.params?.temperature ?? entry.params?.temperature;
  if (temp !== undefined) body.temperature = temp;
  const topP = req.params?.top_p ?? entry.params?.top_p;
  if (topP !== undefined) body.top_p = topP;
  if (req.params?.stop?.length && caps.supports_stop_sequences) body.stop = req.params.stop;

  if (req.tools?.length && caps.tool_calling) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.input_schema },
    }));
    if (req.tool_choice === "auto" || req.tool_choice === "none") body.tool_choice = req.tool_choice;
    else if (req.tool_choice && typeof req.tool_choice === "object") {
      body.tool_choice = { type: "function", function: { name: req.tool_choice.name } };
    }
  }

  if (req.response_format?.type === "json") {
    if (caps.structured_output === "native_schema" && req.response_format.schema) {
      body.response_format = {
        type: "json_schema",
        json_schema: { name: "response_envelope", strict: false, schema: req.response_format.schema },
      };
    } else if (caps.structured_output === "json_mode" || caps.structured_output === "native_schema") {
      body.response_format = { type: "json_object" };
    }
  }

  const headers: Record<string, string> = {};
  if (caps.streaming) {
    headers.accept = "text/event-stream";
    body.stream = true;
    body.stream_options = { include_usage: true };
  }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const secrets = apiKey ? [apiKey] : [];

  try {
    const raw = (await httpJsonPost(
      `${baseUrl.replace(/\/+$/, "")}/chat/completions`,
      headers,
      body,
      ctx,
      secrets,
      caps.streaming ? (response, maxBytes) => readOpenAiEvents(response, maxBytes, ctx) : undefined
    )) as Record<string, unknown>;

    const choices = Array.isArray(raw.choices) ? (raw.choices as Array<Record<string, unknown>>) : [];
    const first = choices[0] ?? {};
    const msg = (first.message ?? {}) as Record<string, unknown>;
    const text = typeof msg.content === "string" ? msg.content : "";

    const rawCalls = Array.isArray(msg.tool_calls) ? (msg.tool_calls as Array<Record<string, unknown>>) : [];
    const toolCalls: ToolCall[] = rawCalls.map((tc, idx) => {
      const fn = (tc.function ?? {}) as Record<string, unknown>;
      let parsed: Record<string, unknown> = {};
      if (typeof fn.arguments === "string") {
        try {
          const v = JSON.parse(fn.arguments);
          parsed = v && typeof v === "object" ? v : { value: v };
        } catch {
          parsed = { _raw: fn.arguments };
        }
      }
      return {
        id: String(tc.id ?? `tc_${idx}`),
        name: String(fn.name ?? ""),
        input: parsed,
      };
    });

    const rawUsage = raw.usage as Record<string, unknown> | undefined;
    const usage =
      rawUsage && typeof rawUsage.prompt_tokens === "number" && typeof rawUsage.completion_tokens === "number"
        ? { input_tokens: rawUsage.prompt_tokens, output_tokens: rawUsage.completion_tokens }
        : { input_tokens: estimateRequestTokens(req), output_tokens: estimateOutputTokens(text, toolCalls), estimated: true };

    // A safety-blocked completion is a provider error, not a successful empty
    // response: normalizing it here prevents wasted repair attempts and stops
    // the pipeline from resending the same content to a fallback provider.
    if (String(first.finish_reason ?? "") === "content_filter") {
      throw new SwarmAdapterError({
        code: "content_filtered",
        message: "Provider blocked the output (finish_reason=content_filter).",
        retryable: false,
      });
    }

    const finishMap: Record<string, NormalizedResponse["stop_reason"]> = {
      stop: "end",
      length: "max_tokens",
      tool_calls: "tool_use",
      content_filter: "error",
    };

    return {
      text,
      tool_calls: toolCalls,
      stop_reason: finishMap[String(first.finish_reason ?? "")] ?? "end",
      usage,
      model_used: String(raw.model ?? entry.model ?? ""),
      alias: entry.alias ?? providerId,
      provider: providerId,
      latency_ms: Date.now() - started,
    };
  } catch (e) {
    throw new SwarmAdapterError(mapHttpError(e, secrets));
  }
}

export class OpenAiAdapter implements ProviderAdapter {
  readonly id = "openai";

  async validate(entry: ModelEntry): Promise<ValidationResult> {
    if (!entry.model) return { ok: false, error: "OpenAI model entry requires a 'model' field." };
    const envName = entry.api_key_env ?? "OPENAI_API_KEY";
    const key = readApiKey(envName);
    if (!key) return { ok: false, error: `Missing environment variable ${envName}` };
    return { ok: true };
  }

  capabilities(entry: ModelEntry): Capabilities {
    return mergeCapabilities(DEFAULT_OPENAI_CAPS, entry);
  }

  async complete(req: NormalizedRequest, entry: ModelEntry, ctx: CallContext): Promise<NormalizedResponse> {
    const envName = entry.api_key_env ?? "OPENAI_API_KEY";
    const key = readApiKey(envName);
    if (!key) {
      throw new SwarmAdapterError({
        code: "auth_error",
        message: `Missing environment variable ${envName}`,
        retryable: false,
      });
    }
    const baseUrl = entry.base_url ?? "https://api.openai.com/v1";
    return runOpenAiChatCompletion(this.id, baseUrl, key, req, entry, ctx, this.capabilities(entry));
  }

  mapError(err: unknown): NormalizedError {
    return mapHttpError(err);
  }
}
