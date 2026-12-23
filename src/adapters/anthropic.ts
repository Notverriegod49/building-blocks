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
  cachesPrompt,
  contentToPlainText,
  effectiveMaxOutputTokens,
  estimateOutputTokens,
  estimateRequestTokens,
  httpJsonPost,
  tokenCount,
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

/**
 * Newer models refuse to be forced to call a tool, and refuse sampling
 * settings. Some proxies don't know cache_control.
 */
type Refusable = "tool_choice" | "temperature" | "top_p" | "cache_control";

function adapt(body: Record<string, unknown>, refused: ReadonlySet<Refusable>): Record<string, unknown> {
  const out = { ...body };
  if (refused.has("temperature")) delete out.temperature;
  if (refused.has("top_p")) delete out.top_p;
  if (refused.has("cache_control")) delete out.cache_control;
  const choice = body.tool_choice as { type?: string; name?: string } | undefined;
  if (refused.has("tool_choice") && choice?.type === "tool") {
    out.tool_choice = { type: "auto" };
    // Ask in the last message, so the beginning stays the same for the cache.
    const note = { type: "text", text: `Call ${choice.name} now. Reply with that tool call only.` };
    const messages = [...(body.messages as Array<{ role: string; content: unknown[] }>)];
    const last = messages.at(-1);
    if (last?.role === "user") messages[messages.length - 1] = { ...last, content: [...last.content, note] };
    else messages.push({ role: "user", content: [note] });
    out.messages = messages;
  }
  // Forcing a tool makes the cached conversation unusable, so don't pay to store it again.
  if ((out.tool_choice as { type?: string } | undefined)?.type === "tool") delete out.cache_control;
  return out;
}

/** Words for a setting the model doesn't take at all, as opposed to a bad value for it. */
const UNSUPPORTED = /not supported|unsupported|deprecated|not (be )?(permitted|allowed|accepted)|unknown|unrecognized|removed/i;

/** The setting a 400 says the model doesn't take, if this request sent it. */
function refusedSetting(err: unknown, sent: Record<string, unknown>): Refusable | undefined {
  const { status, message } = (err ?? {}) as { status?: number; message?: string };
  if (status !== 400 || !message || !UNSUPPORTED.test(message)) return undefined;
  if ((sent.tool_choice as { type?: string } | undefined)?.type === "tool" && message.includes("tool_choice")) return "tool_choice";
  return (["temperature", "top_p", "cache_control"] as const).find((name) => sent[name] !== undefined && message.includes(name));
}

export class AnthropicAdapter implements ProviderAdapter {
  readonly id = "anthropic";
  /** Settings a model has refused, so later calls don't repeat the mistake. */
  private readonly refused = new Map<string, Set<Refusable>>();

  constructor(readonly policy = new ProviderPolicy()) {}

  async validate(entry: ModelEntry): Promise<ValidationResult> {
    if (!entry.model) return { ok: false, error: "Anthropic model entry requires a 'model' field." };
    return this.policy.validate({ ...entry, provider: this.id });
  }

  capabilities(entry: ModelEntry): Capabilities {
    return mergeCapabilities(DEFAULT_ANTHROPIC_CAPS, entry);
  }

  async complete(req: NormalizedRequest, entry: ModelEntry, ctx: CallContext): Promise<NormalizedResponse> {
    const { key, baseUrl } = await this.policy.request({ ...entry, provider: this.id });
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

    if (cachesPrompt(req)) body.cache_control = { type: "ephemeral" };

    const model = `${baseUrl} ${entry.model}`;
    const refused = this.refused.get(model) ?? new Set<Refusable>();
    this.refused.set(model, refused);

    try {
      let raw: Record<string, unknown>;
      for (;;) {
        const sent = adapt(body, refused);
        try {
          raw = (await httpJsonPost(
            `${baseUrl}/v1/messages`,
            { "x-api-key": key, "anthropic-version": "2023-06-01" },
            sent,
            ctx,
            [key]
          )) as Record<string, unknown>;
          break;
        } catch (e) {
          // adapt() leaves out what was refused, so each setting is retried once.
          const setting = refusedSetting(e, sent);
          if (!setting) throw e;
          refused.add(setting);
        }
      }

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
      // Anthropic's input_tokens leaves out what it read from or wrote to the cache.
      const cached = tokenCount(rawUsage?.cache_read_input_tokens) ?? 0;
      const written = tokenCount(rawUsage?.cache_creation_input_tokens) ?? 0;
      const usage =
        rawUsage && typeof rawUsage.input_tokens === "number" && typeof rawUsage.output_tokens === "number"
          ? {
              input_tokens: rawUsage.input_tokens + cached + written,
              output_tokens: rawUsage.output_tokens,
              ...(cached ? { cached_input_tokens: cached } : {}),
              ...(written ? { cache_write_tokens: written } : {}),
            }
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
