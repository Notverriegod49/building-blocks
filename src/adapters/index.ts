import { ProviderPolicy } from "./policy.js";
import { AdapterRegistry } from "./base.js";
import { AnthropicAdapter } from "./anthropic.js";
import { GoogleAdapter } from "./google.js";
import { InheritAdapter, type McpSamplingBridge } from "./inherit.js";
import { CLAUDE_CODE, LocalAgentAdapter, type LocalAgentConfig } from "./local-agent.js";
import { OpenAiAdapter } from "./openai.js";
import { OpenAiCompatibleAdapter } from "./openai-compatible.js";

export function createDefaultAdapterRegistry(samplingBridge?: McpSamplingBridge, policy = new ProviderPolicy(),
    local: { config?: LocalAgentConfig; agentFolders?: string[] } = {}): {
  registry: AdapterRegistry;
  inheritAdapter: InheritAdapter;
} {
  const registry = new AdapterRegistry();
  const inheritAdapter = new InheritAdapter(samplingBridge);
  registry.register(inheritAdapter);
  registry.register(new AnthropicAdapter(policy));
  registry.register(new OpenAiAdapter(policy));
  registry.register(new GoogleAdapter(policy));
  registry.register(new OpenAiCompatibleAdapter(policy));
  registry.register(new LocalAgentAdapter(CLAUDE_CODE, local.config, local.agentFolders));
  return { registry, inheritAdapter };
}

// Scope built-in HTTP adapters to this server without mutating a shared registry
// or adding providers to restricted registries (including the HTTP worker).
export function scopeAdapters(supplied: AdapterRegistry, defaults: AdapterRegistry): AdapterRegistry {
  const registry = new AdapterRegistry();
  for (const id of supplied.list()) {
    const adapter = supplied.get(id)!;
    const scoped = defaults.get(id);
    registry.register(scoped?.policy && adapter.constructor === scoped.constructor ? scoped : adapter);
  }
  return registry;
}

export * from "./policy.js";
export * from "./base.js";
export * from "./inherit.js";
export * from "./anthropic.js";
export * from "./openai.js";
export * from "./google.js";
export * from "./openai-compatible.js";
export * from "./local-agent.js";
export * from "./mock.js";
