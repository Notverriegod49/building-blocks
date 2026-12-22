import { redactSecrets } from "../security.js";
import type {
  CallContext,
  Capabilities,
  ModelEntry,
  NormalizedError,
  NormalizedRequest,
  NormalizedResponse,
  ProviderAdapter,
  ValidationResult,
} from "../types.js";
import { SwarmAdapterError } from "../types.js";
import {
  CONSERVATIVE_CAPABILITIES,
  contentToPlainText,
  estimateOutputTokens,
  estimateRequestTokens,
  mapHttpError,
  mergeCapabilities,
} from "./base.js";

export type MockHandler = (
  req: NormalizedRequest,
  entry: ModelEntry,
  ctx: CallContext
) => Promise<Partial<NormalizedResponse>> | Partial<NormalizedResponse>;

/**
 * Deterministic mock adapter for conformance tests and offline dry-runs.
 */
export class MockAdapter implements ProviderAdapter {
  readonly id: string;
  private handler?: MockHandler;
  public calls: Array<{ req: NormalizedRequest; entry: ModelEntry; ctx: CallContext }> = [];
  private baseCaps: Capabilities;

  constructor(id = "mock", handler?: MockHandler, caps?: Partial<Capabilities>) {
    this.id = id;
    this.handler = handler;
    this.baseCaps = {
      ...CONSERVATIVE_CAPABILITIES,
      context_window: 32000,
      max_output_tokens: 4096,
      tool_calling: true,
      structured_output: "native_schema",
      system_prompt: "native",
      supports_stop_sequences: true,
      ...(caps ?? {}),
    };
  }

  setHandler(handler: MockHandler): void {
    this.handler = handler;
  }

  async validate(entry: ModelEntry): Promise<ValidationResult> {
    if (entry.api_key_env && !process.env[entry.api_key_env]) {
      return { ok: false, error: `Missing environment variable ${entry.api_key_env}` };
    }
    return { ok: true };
  }

  capabilities(entry: ModelEntry): Capabilities {
    return mergeCapabilities(this.baseCaps, entry);
  }

  async complete(req: NormalizedRequest, entry: ModelEntry, ctx: CallContext): Promise<NormalizedResponse> {
    this.calls.push({ req, entry, ctx });
    const started = Date.now();
    const caps = this.capabilities(entry);

    if (ctx.abort.aborted) {
      throw new SwarmAdapterError({ code: "timeout", message: "Aborted", retryable: true });
    }

    const inputTokens = estimateRequestTokens(req);
    if (inputTokens > caps.context_window) {
      throw new SwarmAdapterError({
        code: "context_exceeded",
        message: `Estimated prompt (${inputTokens}) exceeds context_window (${caps.context_window})`,
        retryable: false,
      });
    }

    if (this.handler) {
      const partial = await this.handler(req, entry, ctx);
      const text = partial.text ?? "";
      return {
        text,
        json: partial.json,
        tool_calls: partial.tool_calls ?? [],
        stop_reason: partial.stop_reason ?? "end",
        usage: partial.usage ?? { input_tokens: inputTokens, output_tokens: estimateOutputTokens(text, partial.tool_calls ?? []), estimated: true },
        model_used: partial.model_used ?? entry.model ?? "mock-model",
        alias: entry.alias ?? this.id,
        provider: this.id,
        latency_ms: partial.latency_ms ?? Math.max(1, Date.now() - started),
      };
    }

    // Default behavior: echo valid specialist envelope
    const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
    const promptSummary = lastUser ? redactSecrets(contentToPlainText(lastUser.content)).slice(0, 120) : "";
    const envelope = {
      status: "complete",
      deliverable: {
        summary: `Mock completed by ${entry.alias ?? this.id}`,
        echo: promptSummary,
      },
      assumptions: [],
      needs: [],
      self_check: { passed: true, notes: "mock-ok" },
    };
    const text = JSON.stringify(envelope);

    // If forced tool call is requested, return it as a tool call
    if (req.tool_choice && typeof req.tool_choice === "object") {
      const forcedCalls = [{ id: "mock_tc_1", name: req.tool_choice.name, input: envelope }];
      return {
        text: "",
        tool_calls: forcedCalls,
        stop_reason: "tool_use",
        usage: { input_tokens: inputTokens, output_tokens: estimateOutputTokens("", forcedCalls) },
        model_used: entry.model ?? "mock-model",
        alias: entry.alias ?? this.id,
        provider: this.id,
        latency_ms: Math.max(1, Date.now() - started),
      };
    }

    return {
      text,
      json: req.response_format?.type === "json" ? envelope : undefined,
      tool_calls: [],
      stop_reason: "end",
      usage: { input_tokens: inputTokens, output_tokens: estimateOutputTokens(text) },
      model_used: entry.model ?? "mock-model",
      alias: entry.alias ?? this.id,
      provider: this.id,
      latency_ms: Math.max(1, Date.now() - started),
    };
  }

  mapError(err: unknown): NormalizedError {
    return mapHttpError(err);
  }
}
