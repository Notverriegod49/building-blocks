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
  contentToPlainText,
  effectiveMaxOutputTokens,
  estimateOutputTokens,
  estimateRequestTokens,
  mapHttpError,
  mergeCapabilities,
} from "./base.js";

export interface McpSamplingBridge {
  supportsSampling(): boolean;
  createMessage(params: {
    messages: Array<{
      role: "user" | "assistant";
      content: { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
    }>;
    systemPrompt?: string;
    maxTokens: number;
    temperature?: number;
    stopSequences?: string[];
    modelPreferences?: {
      costPriority?: number;
      speedPriority?: number;
      intelligencePriority?: number;
    };
  }): Promise<{
    role: string;
    content: { type: string; text?: string };
    model: string;
    stopReason?: string;
  }>;
}

const DEFAULT_INHERIT_CAPS: Capabilities = {
  context_window: 128000,
  max_output_tokens: 4096,
  tool_calling: false,
  parallel_tool_calls: false,
  structured_output: "none",
  vision: false,
  streaming: false,
  system_prompt: "native",
  supports_stop_sequences: true,
  token_counting: "local_estimate",
};

/**
 * Host adapter via MCP sampling/createMessage (PROVIDER_ADAPTERS.md §8.1).
 */
export class InheritAdapter implements ProviderAdapter {
  readonly id = "inherit";
  private bridge?: McpSamplingBridge;

  constructor(bridge?: McpSamplingBridge) {
    this.bridge = bridge;
  }

  setBridge(bridge: McpSamplingBridge): void {
    this.bridge = bridge;
  }

  supportsSampling(): boolean {
    return this.bridge?.supportsSampling() ?? false;
  }

  async validate(_entry: ModelEntry): Promise<ValidationResult> {
    if (!this.bridge || !this.bridge.supportsSampling()) {
      return {
        ok: false,
        error: "MCP client does not advertise sampling capability. Set host_model_fallback or bind agents to a registered provider.",
      };
    }
    return { ok: true };
  }

  capabilities(entry: ModelEntry): Capabilities {
    return mergeCapabilities(DEFAULT_INHERIT_CAPS, entry);
  }

  async complete(req: NormalizedRequest, entry: ModelEntry, ctx: CallContext): Promise<NormalizedResponse> {
    if (ctx.abort.aborted) {
      throw new SwarmAdapterError({ code: "timeout", message: "Call aborted.", retryable: false });
    }
    if (!this.bridge || !this.bridge.supportsSampling()) {
      throw new SwarmAdapterError({
        code: "capability_missing",
        message: "Host MCP client does not support sampling/createMessage.",
        retryable: false,
      });
    }

    const started = Date.now();
    const messages = req.messages.map((m) => ({
      role: (m.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
      content: { type: "text" as const, text: contentToPlainText(m.content) },
    }));

    const maxTokens = effectiveMaxOutputTokens(req, entry, this.capabilities(entry), 4096);
    const temperature = req.params?.temperature ?? entry.params?.temperature;

    const modelPreferences =
      ctx.tier === "orchestrator" || ctx.tier === "team_lead"
        ? { intelligencePriority: 0.9, speedPriority: 0.3, costPriority: 0.2 }
        : { intelligencePriority: 0.5, speedPriority: 0.7, costPriority: 0.7 };

    try {
      const result = await this.bridge.createMessage({
        messages,
        systemPrompt: req.system,
        maxTokens,
        temperature,
        stopSequences: req.params?.stop,
        modelPreferences,
      });

      const text = result.content.type === "text" ? (result.content.text ?? "") : "";
      const stopReason =
        result.stopReason === "maxTokens"
          ? "max_tokens"
          : result.stopReason === "stopSequence"
            ? "stop_sequence"
            : "end";

      return {
        text,
        tool_calls: [],
        stop_reason: stopReason,
        usage: {
          input_tokens: estimateRequestTokens(req),
          output_tokens: estimateOutputTokens(text),
          estimated: true,
        },
        model_used: result.model || "host-sampled",
        alias: entry.alias ?? "host",
        provider: this.id,
        latency_ms: Date.now() - started,
      };
    } catch (e) {
      throw new SwarmAdapterError(this.mapError(e));
    }
  }

  mapError(err: unknown): NormalizedError {
    return mapHttpError(err);
  }
}
