/**
 * Opt-in smoke test against real providers. It spends a small amount of money.
 *
 *   npm run smoke                 every configured provider
 *   npm run smoke -- anthropic    one provider
 *
 * A provider is configured when its key (or local endpoint) is set. Each run is
 * one autonomous mission with one team and one specialist, capped by CAPS.
 *
 * SMOKE_GOOGLE_THINKING sets Google's thinking level. Thinking counts as output,
 * so it raises the output and token caps four times.
 */
import { pathToFileURL } from "node:url";
import { createBuildingBlocksServer } from "../src/server.js";
import { runAutonomousSwarm } from "../src/swarm/autonomy.js";
import type { ModelEntry, RoleProfile } from "../src/types.js";

export const CAPS = { max_model_calls: 12, token_budget_total: 40_000, max_output_tokens: 2_048 };

const floor = { min_teams: 1, min_specialists: 1 };
export const PROFILE: RoleProfile = {
  profile_id: "provider_smoke", domain: "Editing", description: "Minimal provider smoke test", keywords: ["smoke"],
  orchestrator_title: "Editor", orchestrator_persona: "You approve small, correct work.",
  team_templates: [{
    team_id: "copy", name: "Copy", lead_title: "Copy lead", lead_persona: "You delegate one small task and review it.",
    mandate: "Write one sentence that defines a checksum. Delegate exactly one task.",
    specialists: [{ role_id: "writer", title: "Writer", persona: "You write one clear sentence.", skills: ["writing"],
      typical_tasks: ["Write a sentence"], outputs: ["sentence"], default_count: 1 }],
    produces: ["sentence"], consumes: [], optional: false, scale_rule: "one writer",
  }],
  cross_cutting_teams: [], integration_order: ["copy"],
  acceptance_gates: [{ gate_id: "sentence_ready", owner: "orchestrator", criteria: ["One sentence defines a checksum"] }],
  min_staffing: { S: floor, M: floor, L: floor, XL: floor },
};

export function configuredProviders(env: NodeJS.ProcessEnv): Record<string, ModelEntry> {
  const out: Record<string, ModelEntry> = {};
  const hosted = [
    ["anthropic", "ANTHROPIC_API_KEY", env.SMOKE_ANTHROPIC_MODEL || "claude-haiku-4-5"],
    ["openai", "OPENAI_API_KEY", env.SMOKE_OPENAI_MODEL || "gpt-4.1-mini"],
    ["google", "GOOGLE_API_KEY", env.SMOKE_GOOGLE_MODEL || "gemini-2.5-flash"],
  ] as const;
  for (const [provider, api_key_env, model] of hosted) if (env[api_key_env]) out[provider] = { provider, model, api_key_env };
  const thinking_level = env.SMOKE_GOOGLE_THINKING as NonNullable<ModelEntry["params"]>["thinking_level"];
  if (out.google && thinking_level) out.google.params = { thinking_level, max_tokens: 4 * CAPS.max_output_tokens };
  if (env.SMOKE_LOCAL_BASE_URL && env.SMOKE_LOCAL_MODEL) {
    out.local = { provider: "openai_compatible", base_url: env.SMOKE_LOCAL_BASE_URL, model: env.SMOKE_LOCAL_MODEL, api_key_env: null };
  }
  return out;
}

/** Model settings and token budget for one capped run. */
export function capped(entry: ModelEntry, budget: number) {
  const max_tokens = entry.params?.max_tokens ?? CAPS.max_output_tokens;
  return { entry: { ...entry, params: { ...entry.params, max_tokens } }, max_tokens, budget: budget * max_tokens / CAPS.max_output_tokens };
}

export async function smoke(entry: ModelEntry) {
  const { coordinator } = createBuildingBlocksServer();
  coordinator.profiles.register(structuredClone(PROFILE));
  const run = capped(entry, CAPS.token_budget_total);
  return runAutonomousSwarm(coordinator, {
    request: "Define a checksum in one sentence.", profile_hint: PROFILE.profile_id, complexity: "S",
    max_model_calls: CAPS.max_model_calls, max_integration_rounds: 2, max_lead_rounds: 1, max_rework_rounds: 1,
    init: {
      models: { smoke: run.entry },
      model_bindings: { tiers: { orchestrator: "smoke", team_lead: "smoke", specialist: "smoke" } },
      budgets: { token_budget_total: run.budget },
    },
  });
}

async function main() {
  const only = process.argv.slice(2);
  const providers = Object.entries(configuredProviders(process.env)).filter(([name]) => !only.length || only.includes(name));
  if (!providers.length) {
    // An empty run must not look like a passing one.
    console.error("No matching provider is configured. Set a provider API key, or SMOKE_LOCAL_BASE_URL and SMOKE_LOCAL_MODEL.");
    process.exitCode = 2;
    return;
  }
  // Separate providers share no quota, so run them together.
  const results = await Promise.all(providers.map(async ([name, entry]) => {
    try {
      const r = await smoke(entry);
      return { name, model: entry.model, status: r.status, calls: r.total_model_calls, tokens: r.budget.total_tokens, failure_reason: r.failure_reason };
    } catch (e) {
      return { name, model: entry.model, status: "error", failure_reason: (e as Error).message };
    }
  }));
  console.log(JSON.stringify(results, null, 2));
  if (results.some((r) => r.status !== "delivered")) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
