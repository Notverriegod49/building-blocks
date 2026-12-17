import { AdapterRegistry } from "./base.js";
import { AnthropicAdapter } from "./anthropic.js";
import { GoogleAdapter } from "./google.js";
import { InheritAdapter, type McpSamplingBridge } from "./inherit.js";
import { OpenAiAdapter } from "./openai.js";
import { OpenAiCompatibleAdapter } from "./openai-compatible.js";

export function createDefaultAdapterRegistry(samplingBridge?: McpSamplingBridge): {
  registry: AdapterRegistry;
  inheritAdapter: InheritAdapter;
} {
  const registry = new AdapterRegistry();
  const inheritAdapter = new InheritAdapter(samplingBridge);
  registry.register(inheritAdapter);
  registry.register(new AnthropicAdapter());
  registry.register(new OpenAiAdapter());
  registry.register(new GoogleAdapter());
  registry.register(new OpenAiCompatibleAdapter());
  return { registry, inheritAdapter };
}

export * from "./base.js";
export * from "./inherit.js";
export * from "./anthropic.js";
export * from "./openai.js";
export * from "./google.js";
export * from "./openai-compatible.js";
export * from "./mock.js";
