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
  tokenCount,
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
        generationConfig.responseJsonSchema = geminiSchema(req.response_format.schema);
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
            parametersJsonSchema: geminiSchema(t.input_schema),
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
      const cached = tokenCount(meta?.cachedContentTokenCount);
      const usage =
        meta && typeof meta.promptTokenCount === "number" && typeof meta.candidatesTokenCount === "number"
          ? {
              input_tokens: meta.promptTokenCount,
              output_tokens: meta.candidatesTokenCount + thoughts,
              ...(cached ? { cached_input_tokens: cached } : {}),
            }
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

const LIMITS = ["minLength", "maxLength", "minItems", "maxItems", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "pattern"];
/** Copied references can multiply. Past this total they become open values. */
const MAX_INLINED_CHARS = 50_000;
const KEPT = new Set(["type", "format", "title", "description", "enum", "items", "prefixItems", "anyOf", "oneOf", "properties", "required", "additionalProperties", "$ref", "$defs"]);

/**
 * Reduce a JSON Schema to what Gemini accepts. The pipeline still checks every
 * answer against the full schema, so this only guides the model.
 * - Gemini refuses a large schema that has numeric, length or pattern limits.
 *   Those move to the description.
 * - It fills an object without declared properties with {}, silently losing the
 *   content, unless additional properties are explicitly allowed.
 */
export function geminiSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return convertSchema(schema, schema, [], { chars: MAX_INLINED_CHARS });
}

/** The schema that a local reference such as "#/properties/name" points at. */
function resolvePointer(root: unknown, ref: string): unknown {
  return ref.split("/").slice(1).reduce<unknown>((at, part) => {
    const key = part.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/~1/g, "/").replace(/~0/g, "~");
    return at && typeof at === "object" && Object.hasOwn(at, key) ? (at as Record<string, unknown>)[key] : undefined;
  }, root);
}

function convertSchema(schema: Record<string, unknown>, root: Record<string, unknown>, inlined: string[], budget: { chars: number }): Record<string, unknown> {
  const ref = schema.$ref;
  if (typeof ref === "string" && ref.startsWith("#/") && !/^#\/(\$defs|definitions)\/[^/]+$/.test(ref)) {
    // The conversion moves properties, so a reference into them is replaced by its target.
    const { $ref: _, ...siblings } = schema;
    let target = inlined.includes(ref) || budget.chars <= 0 ? undefined : resolvePointer(root, ref);
    budget.chars -= JSON.stringify(target ?? {}).length;
    if (budget.chars < 0) target = undefined;
    return convertSchema({ ...(target && typeof target === "object" ? target : {}), ...siblings }, root, [...inlined, ref], budget);
  }
  const convert = (v: unknown): unknown => Array.isArray(v) ? v.map(convert)
    : v && typeof v === "object" ? convertSchema(v as Record<string, unknown>, root, inlined, budget) : v;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "const") { if (typeof v === "string" || typeof v === "number") out.enum = [v]; }
    else if (k === "enum" || k === "required") out[k] = v;
    else if (k === "$ref") out[k] = String(v).replace("#/definitions/", "#/$defs/");
    else if (k === "properties" || k === "$defs" || k === "definitions") {
      // Keys here are names, which can look like keywords.
      const named = Object.fromEntries(Object.entries(v as object).map(([name, child]) => [name, convert(child)]));
      if (k === "properties") out[k] = named;
      else out.$defs = { ...(out.$defs as object | undefined), ...named };
    } else if (KEPT.has(k)) out[k] = convert(v);
  }
  // Gemini has no allOf. Fold in the object shapes, which is what people use it for.
  for (const part of (Array.isArray(schema.allOf) ? schema.allOf.map(convert) : []) as Record<string, unknown>[]) {
    if (part?.$ref && !out.anyOf) out.anyOf = [part];
    if (part?.properties) {
      out.properties = { ...(part.properties as object), ...(out.properties as object | undefined) };
      out.type ??= "object";
    }
    if (Array.isArray(part?.required)) out.required = [...new Set([...((out.required as string[] | undefined) ?? []), ...part.required])];
  }
  const extra = out.additionalProperties;
  if ([out.type].flat().includes("object") && !out.properties && (extra === undefined || (extra && typeof extra === "object" && !Object.keys(extra).length))) {
    out.additionalProperties = true;
  }
  const limits = LIMITS.filter((k) => schema[k] !== undefined && Math.abs(Number(schema[k])) !== Number.MAX_SAFE_INTEGER)
    .map((k) => `${k} ${schema[k]}`);
  if (limits.length) out.description = [out.description, `(${limits.join(", ")})`].filter(Boolean).join(" ");
  return alternatives(schema, out);
}

/**
 * Gemini has no if/then, and it often leaves out a field that only one action
 * needs. For "if action is X, then require Y", offer two exact shapes instead.
 * Any other condition is left to the full check after the reply.
 */
function alternatives(schema: Record<string, unknown>, out: Record<string, unknown>): Record<string, unknown> {
  const test = schema.if as { properties?: Record<string, Record<string, unknown>>; required?: string[] } | undefined;
  const [[name, when] = [], ...others] = Object.entries(test?.properties ?? {});
  const needs = (schema.then as { required?: string[] } | undefined)?.required;
  const props = out.properties as Record<string, Record<string, unknown>> | undefined;
  const choices = name && props?.[name]?.enum;
  if (!name || !when || !props || !needs || out.anyOf || others.length || Object.keys(when).join() !== "const" ||
      Object.keys(test!).some((k) => k !== "properties" && k !== "required") || test!.required?.some((k) => k !== name) ||
      !Array.isArray(choices) || !choices.includes(when.const) || choices.length < 2) return out;
  // The only supported else is one that keeps lists empty. Those are left out.
  const required = (out.required as string[] | undefined) ?? [];
  const { properties: empty = {}, ...unsupported } = (schema.else ?? {}) as { properties?: Record<string, { maxItems?: number }> };
  if (Object.keys(unsupported).length || Object.values(empty).some((v) => v.maxItems !== 0) ||
      required.some((k) => Object.hasOwn(empty, k))) return out;
  const rest = Object.fromEntries(Object.entries(props).filter(([key]) => !Object.hasOwn(empty, key)));
  const { $defs, ...shape } = out;
  return { ...($defs ? { $defs } : {}), anyOf: [
    { ...shape, properties: { ...props, [name]: { ...props[name], enum: [when.const] } }, required: [...new Set([...required, ...needs])] },
    { ...shape, properties: { ...rest, [name]: { ...props[name], enum: choices.filter((choice) => choice !== when.const) } } },
  ] };
}
