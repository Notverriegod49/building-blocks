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

const DEFAULT_ANTHROPIC_CAPS: Capabilities = {
  context_window: 200000,
  max_output_tokens: 8192,
  tool_calling: true,
  parallel_tool_calls: true,
  structured_output: "tool_forced",
  vision: true,
  // Flags describe this adapter, not the provider API: only complete() is
  // implemented (no stream()), so streaming must not be claimed.
  streaming: false,
  system_prompt: "native",
  supports_stop_sequences: true,
  token_counting: "local_estimate",
};

export class AnthropicAdapter implements ProviderAdapter {
  readonly id = "anthropic";

  async validate(entry: ModelEntry): Promise<ValidationResult> {
    if (!entry.model) return { ok: false, error: "Anthropic model entry requires a 'model' field." };
    const envName = entry.api_key_env ?? "ANTHROPIC_API_KEY";
    const key = readApiKey(envName);
    if (!key) return { ok: false, error: `Missing environment variable ${envName}` };
    return { ok: true };
  }

  capabilities(entry: ModelEntry): Capabilities {
    return mergeCapabilities(DEFAULT_ANTHROPIC_CAPS, entry);
  }

  async complete(req: NormalizedRequest, entry: ModelEntry, ctx: CallContext): Promise<NormalizedResponse> {
    const envName = entry.api_key_env ?? "ANTHROPIC_API_KEY";
    const key = readApiKey(envName);
    if (!key) {
      throw new SwarmAdapterError({
        code: "auth_error",
        message: `Missing environment variable ${envName}`,
        retryable: false,
      });
    }

    const baseUrl = (entry.base_url ?? "https://api.anthropic.com").replace(/\/+$/, "");
    const started = Date.now();
    const caps = this.capabilities(entry);

    const messages: Array<{ role: string; content: Array<Record<string, unknown>> }> = [];
    req.messages.forEach((m, i) => {
      if (m.role === "tool") {
        const block = { type: "tool_result", tool_use_id: m.tool_call_id, content: contentToPlainText(m.content) };
        // Results for one turn's parallel calls belong in one user message.
        if (req.messages[i - 1]?.role === "tool") messages.at(-1)!.content.push(block);
        else messages.push({ role: "user", content: [block] });
        return;
      }
      messages.push({
        role: m.role,
        content: m.content.map((part) => {
          if (part.type === "text") return { type: "text", text: part.text };
          if (part.type === "image") {
            return {
              type: "image",
              source: { type: "base64", media_type: part.media_type, data: part.data_base64 },
            };
          }
          return { type: "tool_use", id: part.id, name: part.name, input: part.input };
        }),
      });
    });

    const body: Record<string, unknown> = {
      model: entry.model,
      max_tokens: effectiveMaxOutputTokens(req, entry, caps, 4096),
      messages,
    };

    if (req.system) body.system = req.system;
    const temp = req.params?.temperature ?? entry.params?.temperature;
    if (temp !== undefined) body.temperature = temp;
    const topP = req.params?.top_p ?? entry.params?.top_p;
    if (topP !== undefined) body.top_p = topP;
    if (req.params?.stop?.length) body.stop_sequences = req.params.stop;

    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.input_schema,
      }));
      if (req.tool_choice === "auto") body.tool_choice = { type: "auto" };
      else if (req.tool_choice === "none") body.tool_choice = { type: "none" };
      else if (req.tool_choice && typeof req.tool_choice === "object") {
        body.tool_choice = { type: "tool", name: req.tool_choice.name };
      }
    }

    try {
      const raw = (await httpJsonPost(
        `${baseUrl}/v1/messages`,
        { "x-api-key": key, "anthropic-version": "2023-06-01" },
        body,
        ctx,
        [key]
      )) as Record<string, unknown>;

      const blocks = Array.isArray(raw.content) ? (raw.content as Array<Record<string, unknown>>) : [];
      const textParts: string[] = [];
      const toolCalls: ToolCall[] = [];

      for (const b of blocks) {
        if (b.type === "text" && typeof b.text === "string") textParts.push(b.text);
        else if (b.type === "tool_use") {
          toolCalls.push({
            id: String(b.id ?? `tc_${toolCalls.length}`),
            name: String(b.name ?? ""),
            input: (b.input && typeof b.input === "object" ? b.input : {}) as Record<string, unknown>,
          });
        }
      }

      const text = textParts.join("\n");
      const rawUsage = raw.usage as Record<string, unknown> | undefined;
      const usage =
        rawUsage && typeof rawUsage.input_tokens === "number" && typeof rawUsage.output_tokens === "number"
          ? { input_tokens: rawUsage.input_tokens, output_tokens: rawUsage.output_tokens }
          : { input_tokens: estimateRequestTokens(req), output_tokens: estimateOutputTokens(text, toolCalls), estimated: true };

      if (String(raw.stop_reason ?? "") === "refusal") {
        throw new SwarmAdapterError({
          code: "content_filtered",
          message: "Provider refused the request (stop_reason=refusal).",
          retryable: false,
        });
      }

      const stopMap: Record<string, NormalizedResponse["stop_reason"]> = {
        end_turn: "end",
        max_tokens: "max_tokens",
        tool_use: "tool_use",
        stop_sequence: "stop_sequence",
      };

      return {
        text,
        tool_calls: toolCalls,
        stop_reason: stopMap[String(raw.stop_reason ?? "")] ?? "end",
        usage,
        model_used: String(raw.model ?? entry.model ?? ""),
        alias: entry.alias ?? "anthropic",
        provider: this.id,
        latency_ms: Date.now() - started,
      };
    } catch (e) {
      throw new SwarmAdapterError(mapHttpError(e, [key]));
    }
  }

  mapError(err: unknown): NormalizedError {
    return mapHttpError(err);
  }
}
