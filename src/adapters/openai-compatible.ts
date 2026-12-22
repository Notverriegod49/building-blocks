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
import { ProviderPolicy } from "./policy.js";
import { CONSERVATIVE_CAPABILITIES, mapHttpError, mergeCapabilities } from "./base.js";
import { runOpenAiChatCompletion } from "./openai.js";

/**
 * OpenAI-compatible adapter for Ollama, llama.cpp, vLLM, LM Studio, and gateways.
 * Defaults to text-only, no tools, prompt-only structured output unless overridden (PROVIDER_ADAPTERS.md §8.5).
 */
export class OpenAiCompatibleAdapter implements ProviderAdapter {
  readonly id = "openai_compatible";

  constructor(readonly policy = new ProviderPolicy()) {}

  async validate(entry: ModelEntry): Promise<ValidationResult> {
    if (!entry.base_url) {
      return { ok: false, error: "openai_compatible entry requires 'base_url' (e.g. http://localhost:11434/v1)." };
    }
    if (!entry.model) {
      return { ok: false, error: "openai_compatible entry requires 'model'." };
    }
    return this.policy.validate({ ...entry, provider: this.id });
  }

  capabilities(entry: ModelEntry): Capabilities {
    return mergeCapabilities(
      {
        ...CONSERVATIVE_CAPABILITIES,
        system_prompt: "native",
        supports_stop_sequences: true,
      },
      entry
    );
  }

  async complete(req: NormalizedRequest, entry: ModelEntry, ctx: CallContext): Promise<NormalizedResponse> {
    if (!entry.base_url) {
      throw new SwarmAdapterError({
        code: "invalid_request",
        message: "openai_compatible entry requires 'base_url'.",
        retryable: false,
      });
    }
    const { key, baseUrl } = await this.policy.request({ ...entry, provider: this.id });
    return runOpenAiChatCompletion(this.id, baseUrl, key, req, entry, ctx, this.capabilities(entry));
  }

  mapError(err: unknown): NormalizedError {
    return mapHttpError(err);
  }
}
