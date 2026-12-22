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
import { ProviderPolicy } from "./policy.js";
import {
  contentToPlainText,
  effectiveMaxOutputTokens,
  estimateOutputTokens,
  estimateRequestTokens,
  httpJsonPost,
  mapHttpError,
  mergeCapabilities,
} from "./base.js";

const DEFAULT_GOOGLE_CAPS: Capabilities = {
  context_window: 1000000,
  max_output_tokens: 8192,
  tool_calling: true,
  parallel_tool_calls: true,
  structured_output: "native_schema",
  vision: true,
  // Flags describe this adapter, not the provider API: only complete() is
  // implemented (no stream()), so streaming must not be claimed.
  streaming: false,
  system_prompt: "native",
  supports_stop_sequences: true,
  token_counting: "local_estimate",
};

export class GoogleAdapter implements ProviderAdapter {
  readonly id = "google";

  constructor(readonly policy = new ProviderPolicy()) {}

  async validate(entry: ModelEntry): Promise<ValidationResult> {
    if (!entry.model) return { ok: false, error: "Google model entry requires a 'model' field." };
    return this.policy.validate({ ...entry, provider: this.id });
  }

  capabilities(entry: ModelEntry): Capabilities {
    return mergeCapabilities(DEFAULT_GOOGLE_CAPS, entry);
  }

  async complete(req: NormalizedRequest, entry: ModelEntry, ctx: CallContext): Promise<NormalizedResponse> {
    const { key, baseUrl } = await this.policy.request({ ...entry, provider: this.id });
    const started = Date.now();
    const caps = this.capabilities(entry);

    // Gemini matches a functionResponse to its functionCall by function NAME,
    // not by call id; recover the name from the assistant tool_use history.
    const toolNameById = new Map<string, string>();
    for (const m of req.messages) {
      if (m.role !== "assistant") continue;
      for (const part of m.content) {
        if (part.type === "tool_use") toolNameById.set(part.id, part.name);
      }
    }

    const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
    req.messages.forEach((m, i) => {
      if (m.role === "tool") {
        const part = {
          functionResponse: {
            name: toolNameById.get(m.tool_call_id) ?? m.tool_call_id,
            response: { result: contentToPlainText(m.content) },
          },
        };
        // Results for one turn's parallel calls must arrive together.
        if (req.messages[i - 1]?.role === "tool") contents.at(-1)!.parts.push(part);
        else contents.push({ role: "user", parts: [part] });
        return;
      }
      const role = m.role === "assistant" ? "model" : "user";
      const parts = m.content.map((p) => {
        if (p.type === "text") return { text: p.text };
        if (p.type === "image") return { inlineData: { mimeType: p.media_type, data: p.data_base64 } };
        // Gemini 3 and later refuse a call that comes back without its signature.
        return { functionCall: { name: p.name, args: p.input }, ...(p.signature ? { thoughtSignature: p.signature } : {}) };
      });
      contents.push({ role, parts });
    });

    const generationConfig: Record<string, unknown> = {};
    generationConfig.maxOutputTokens = effectiveMaxOutputTokens(req, entry, caps, caps.max_output_tokens);
    const temp = req.params?.temperature ?? entry.params?.temperature;
    if (temp !== undefined) generationConfig.temperature = temp;
    const topP = req.params?.top_p ?? entry.params?.top_p;
    if (topP !== undefined) generationConfig.topP = topP;
    const thinkingLevel = req.params?.thinking_level ?? entry.params?.thinking_level;
    if (thinkingLevel) generationConfig.thinkingConfig = { thinkingLevel };
    if (req.params?.stop?.length) generationConfig.stopSequences = req.params.stop;

    if (req.response_format?.type === "json" && caps.structured_output !== "none") {
      generationConfig.responseMimeType = "application/json";
      if (caps.structured_output === "native_schema" && req.response_format.schema) {
        generationConfig.responseSchema = sanitizeGeminiSchema(req.response_format.schema);
      }
    }

    const body: Record<string, unknown> = { contents, generationConfig };
    if (req.system) {
      body.systemInstruction = { parts: [{ text: req.system }] };
    }
    if (req.tools?.length) {
      body.tools = [
        {
          functionDeclarations: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: sanitizeGeminiSchema(t.input_schema),
          })),
        },
      ];
      if (req.tool_choice === "none") {
        body.toolConfig = { functionCallingConfig: { mode: "NONE" } };
      } else if (req.tool_choice && typeof req.tool_choice === "object") {
        body.toolConfig = {
          functionCallingConfig: { mode: "ANY", allowedFunctionNames: [req.tool_choice.name] },
        };
      }
    }

    try {
      const url = `${baseUrl}/models/${encodeURIComponent(entry.model ?? "")}:generateContent`;
      const raw = (await httpJsonPost(url, { "x-goog-api-key": key }, body, ctx, [key])) as Record<string, unknown>;
      const candidates = Array.isArray(raw.candidates) ? (raw.candidates as Array<Record<string, unknown>>) : [];
      const first = candidates[0] ?? {};
      const content = (first.content ?? {}) as Record<string, unknown>;
      const parts = Array.isArray(content.parts) ? (content.parts as Array<Record<string, unknown>>) : [];

      const textParts: string[] = [];
      const toolCalls: ToolCall[] = [];
      for (const p of parts) {
        if (p.thought === true) continue; // A thinking summary, not part of the answer.
        if (typeof p.text === "string") textParts.push(p.text);
        else if (p.functionCall && typeof p.functionCall === "object") {
          const fc = p.functionCall as Record<string, unknown>;
          toolCalls.push({
            // Results are matched to names by ID across turns, so IDs can't repeat.
            id: `gfc_${toolNameById.size + toolCalls.length}`,
            name: String(fc.name ?? ""),
            input: (fc.args && typeof fc.args === "object" ? fc.args : {}) as Record<string, unknown>,
            ...(typeof p.thoughtSignature === "string" ? { signature: p.thoughtSignature } : {}),
          });
        }
      }

      const text = textParts.join("\n");
      const meta = raw.usageMetadata as Record<string, unknown> | undefined;
      // Thinking models report reasoning tokens separately; they are billed as
      // output, so dropping them would undercount spend.
      const thoughts =
        meta && typeof meta.thoughtsTokenCount === "number" && Number.isFinite(meta.thoughtsTokenCount) && meta.thoughtsTokenCount >= 0
          ? meta.thoughtsTokenCount
          : 0;
      const usage =
        meta && typeof meta.promptTokenCount === "number" && typeof meta.candidatesTokenCount === "number"
          ? { input_tokens: meta.promptTokenCount, output_tokens: meta.candidatesTokenCount + thoughts }
          : { input_tokens: estimateRequestTokens(req), output_tokens: estimateOutputTokens(text, toolCalls), estimated: true };

      const finish = String(first.finishReason ?? "");
      const safetyFinish = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY"]);
      const promptBlocked = Boolean((raw.promptFeedback as Record<string, unknown> | undefined)?.blockReason);
      if (safetyFinish.has(finish) || promptBlocked) {
        throw new SwarmAdapterError({
          code: "content_filtered",
          message: `Provider blocked the content (finishReason=${finish || "none"}${promptBlocked ? ", promptFeedback.blockReason set" : ""}).`,
          retryable: false,
        });
      }
      const stopReason: NormalizedResponse["stop_reason"] =
        finish === "MAX_TOKENS"
          ? "max_tokens"
          : finish === "SAFETY"
            ? "error"
            : toolCalls.length > 0
              ? "tool_use"
              : "end";

      return {
        text,
        tool_calls: toolCalls,
        stop_reason: stopReason,
        usage,
        model_used: entry.model ?? "",
        alias: entry.alias ?? "google",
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

/**
 * Strips JSON Schema keywords not accepted by Gemini's schema subset.
 */
function sanitizeGeminiSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const disallowed = new Set(["$schema", "additionalProperties", "$id", "default", "examples"]);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (disallowed.has(k)) continue;
    if (Array.isArray(v)) {
      out[k] = v.map((item) =>
        item && typeof item === "object" ? sanitizeGeminiSchema(item as Record<string, unknown>) : item
      );
    } else if (v && typeof v === "object") {
      out[k] = sanitizeGeminiSchema(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}
