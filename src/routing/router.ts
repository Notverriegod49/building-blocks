import type {
  Capabilities,
  ModelBindings,
  ModelEntry,
  SwarmConfig,
  SwarmLimits,
  SwarmPlan,
  Tier,
} from "../types.js";
import type { AdapterRegistry, InheritAdapter } from "../adapters/index.js";
import { trackSecretEnvVar, validateApiKeyEnvName, validateBaseUrl, validateSafeIdentifier } from "../security.js";

/** Assisted planning assumes 2k tokens per call, split 65% input / 35% output. */
export function estimateModelCost(config: SwarmConfig, alias: string, calls = 1): number {
  const rate = config.budgets?.cost_units?.[alias];
  return calls * (rate ? rate.in * 1.3 + rate.out * 0.7 : (config.models[alias]?.cost_tier ?? 1) * 0.25);
}

export interface ResolutionRequirements {
  estimated_tokens?: number;
  max_output_tokens?: number;
  needs_tools?: boolean;
  needs_structured_output?: boolean;
  needs_vision?: boolean;
  private_only?: boolean;
  max_cost_tier?: number;
  /** Ordered, exhaustive whitelist for independent review, including fallback. */
  review_aliases?: string[];
}

export interface AgentTarget {
  tier: Tier;
  team_id?: string;
  role_id?: string;
  model_hint?: string;
  assigned_model?: string; // assisted mode assignment
}

export interface ResolutionResult {
  primary: string;
  selected: string;
  chain: string[];
  skipped: Array<{ alias: string; reason: string }>;
  reason: string;
}

export class NoCapableModelError extends Error {
  // Normalized-error shape so a fail-closed routing refusal surfaced through the
  // coordinator is recorded as a distinct, non-retryable capability failure
  // rather than a generic "unknown" exception.
  public readonly code = "capability_missing" as const;
  public readonly retryable = false;
  public readonly skipped: Array<{ alias: string; reason: string }>;
  public readonly requirements: ResolutionRequirements;

  constructor(
    message: string,
    skipped: Array<{ alias: string; reason: string }>,
    requirements: ResolutionRequirements
  ) {
    super(message);
    this.name = "NoCapableModelError";
    this.skipped = skipped;
    this.requirements = requirements;
  }
}

export const SWARM_CEILINGS = {
  messages_per_agent: 64, message_chars: 4096, digest_chars: 8192, answer_calls: 128, question_seconds: 300,
  max_teams: 128, max_specialists_per_team: 128, max_concurrent_specialists: 256,
  review_batch_size: 4, max_review_rounds: 100, token_budget_total: 100_000_000,
  timeout_seconds_per_task: 86_400, max_tool_iterations: 256,
};

export const MODEL_CEILINGS = {
  max_concurrent: 1024, requests_per_minute: 1_000_000, tokens_per_minute: 500_000_000,
};

export function limitErrors(limits: unknown, ceilings: Record<string, number> = SWARM_CEILINGS): string[] {
  if (limits === undefined) return [];
  if (!limits || typeof limits !== "object" || Array.isArray(limits)) return ["limits must be an object."];
  const errors: string[] = [];
  if (ceilings === SWARM_CEILINGS && "communication" in limits && typeof limits.communication !== "boolean")
    errors.push("limits.communication must be a boolean.");
  for (const [key, cap] of Object.entries(ceilings)) {
    if (!Object.hasOwn(limits, key)) continue;
    const value = (limits as Record<string, number>)[key];
    if (!Number.isSafeInteger(value) || value < 1 || value > cap) {
      errors.push("limits." + key + " must be an integer from 1 to " + cap + ".");
    }
  }
  return errors;
}

export const DEFAULT_LIMITS: SwarmLimits = {
  max_teams: 12,
  max_specialists_per_team: 8,
  max_concurrent_specialists: 16,
  max_review_rounds: 3,
  token_budget_total: 500000,
  timeout_seconds_per_task: 120,
  max_tool_iterations: 12,
};

export const HOST_RESERVED = 'The model alias "host" is reserved for the connected app. Use another alias.';

export function normalizeSwarmConfig(input: Partial<SwarmConfig> & {
  specialist_model?: {
    provider: string;
    model: string;
    family?: string;
    api_key_env?: string | null;
    base_url?: string;
    temperature?: number;
    max_tokens?: number;
    tags?: string[];
    cost_tier?: number;
    context_window?: number;
  };
}): SwarmConfig {
  const models: Record<string, ModelEntry> = {
    host: { provider: "inherit", alias: "host", cost_tier: 3, tags: ["general", "reasoning", "host"] },
  };

  for (const [alias, entry] of Object.entries(input.models ?? {})) {
    // "host" always means the connected app's own model, in bindings and in data_disclosure.
    if (alias === "host" && entry.provider !== "inherit") throw new Error(HOST_RESERVED);
    models[alias] = { ...entry, alias };
  }

  let bindings: ModelBindings;
  if (input.specialist_model && !input.model_bindings) {
    const sm = input.specialist_model;
    const alias = "specialist_default";
    models[alias] = {
      alias,
      provider: sm.provider,
      model: sm.model,
      family: sm.family,
      api_key_env: sm.api_key_env,
      base_url: sm.base_url,
      params: {
        ...(sm.temperature !== undefined ? { temperature: sm.temperature } : {}),
        ...(sm.max_tokens !== undefined ? { max_tokens: sm.max_tokens } : {}),
      },
      tags: sm.tags ?? ["general"],
      cost_tier: sm.cost_tier ?? 1,
      context_window: sm.context_window,
      in_pool: true,
    };
    bindings = {
      tiers: { orchestrator: "host", team_lead: "host", specialist: alias },
      teams: {},
      roles: {},
    };
  } else {
    bindings = {
      tiers: {
        orchestrator: input.model_bindings?.tiers?.orchestrator ?? "host",
        team_lead: input.model_bindings?.tiers?.team_lead ?? "host",
        specialist: input.model_bindings?.tiers?.specialist ?? "",
      },
      teams: structuredClone(input.model_bindings?.teams ?? {}),
      roles: structuredClone(input.model_bindings?.roles ?? {}),
    };
  }

  return {
    models,
    model_bindings: bindings,
    global_default: input.global_default,
    host_model_fallback: input.host_model_fallback,
    fallbacks: structuredClone(input.fallbacks ?? {}),
    retry: input.retry,
    model_selection: input.model_selection ?? "static",
    model_pool: input.model_pool ? [...input.model_pool] : undefined,
    budgets: input.budgets,
    prompt_adapters: input.prompt_adapters,
    review_policy: input.review_policy,
    minimum_gate_trust: input.minimum_gate_trust,
    partial_delivery: input.partial_delivery,
    limits: input.limits,
    privacy: input.privacy,
    ...(input.model_hints === undefined ? {} : { model_hints: input.model_hints }),
    debug: input.debug ?? false,
    skip_validation_pings: input.skip_validation_pings ?? false,
  };
}

export class ModelRouter {
  constructor(
    private adapters: AdapterRegistry,
    private inheritAdapter?: InheritAdapter
  ) {}

  getCapabilities(entry: ModelEntry): Capabilities {
    const adapter = this.adapters.get(entry.provider);
    if (!adapter) {
      throw new Error(`No adapter registered for provider "${entry.provider}".`);
    }
    return adapter.capabilities(entry);
  }

  /**
   * 7-point validation checklist run at swarm_init (MODEL_ROUTING.md §12).
   * Reports ALL failures together, not one at a time.
   */
  async validateConfig(config: SwarmConfig): Promise<{ errors: string[]; warnings: string[] }> {
    const errors: string[] = [];
    const warnings: string[] = [];
    const limits: SwarmLimits = { ...DEFAULT_LIMITS, ...(config.limits ?? {}) };

    errors.push(...limitErrors(limits));
    // Validate model entry api_key_env hygiene, safe alias, base_url, & adapter existence
    for (const [alias, entry] of Object.entries(config.models)) {
      errors.push(...limitErrors(entry.limits, MODEL_CEILINGS).map(message => alias + ": " + message));
      const idErr = validateSafeIdentifier(alias, "Model alias");
      if (idErr) errors.push(idErr);
      const envErr = validateApiKeyEnvName(entry.api_key_env);
      if (envErr) errors.push(`Model "${alias}": ${envErr}`);
      const urlErr = validateBaseUrl(entry.base_url);
      if (urlErr) errors.push(`Model "${alias}": ${urlErr}`);
      if (!envErr && !urlErr) {
        const denied = this.adapters.destinationError(entry);
        if (denied) errors.push(`Model "${alias}": ${denied}`);
        else trackSecretEnvVar(entry.api_key_env);
      }
      if (!this.adapters.has(entry.provider)) {
        errors.push(`Model "${alias}": unknown provider "${entry.provider}". Registered: ${this.adapters.list().join(", ")}.`);
      }
      if (entry.provider !== "inherit" && !entry.model) {
        errors.push(`Model "${alias}": missing required "model" field for provider "${entry.provider}".`);
      }
    }

    // 1. Every alias referenced in bindings, fallbacks, and the pool exists in the registry.
    const referenced = new Set<string>();
    const checkRef = (alias: string | undefined, where: string) => {
      if (!alias) return;
      referenced.add(alias);
      if (!config.models[alias]) {
        errors.push(`Referenced alias "${alias}" in ${where} does not exist in the model registry.`);
      }
    };

    checkRef(config.model_bindings.tiers.orchestrator, "model_bindings.tiers.orchestrator");
    checkRef(config.model_bindings.tiers.team_lead, "model_bindings.tiers.team_lead");
    checkRef(config.model_bindings.tiers.specialist, "model_bindings.tiers.specialist");
    checkRef(config.global_default, "global_default");
    checkRef(config.host_model_fallback, "host_model_fallback");

    for (const [teamId, tb] of Object.entries(config.model_bindings.teams ?? {})) {
      checkRef(tb.team_lead, `model_bindings.teams.${teamId}.team_lead`);
      checkRef(tb.specialist, `model_bindings.teams.${teamId}.specialist`);
    }
    for (const [roleId, alias] of Object.entries(config.model_bindings.roles ?? {})) {
      checkRef(alias, `model_bindings.roles.${roleId}`);
    }
    for (const [from, list] of Object.entries(config.fallbacks ?? {})) {
      checkRef(from, `fallbacks.${from}`);
      for (const to of list) checkRef(to, `fallbacks.${from} -> ${to}`);
    }
    for (const alias of config.model_pool ?? []) {
      checkRef(alias, "model_pool");
    }

    // 2. tiers.specialist is bound.
    if (!config.model_bindings.tiers.specialist) {
      errors.push("model_bindings.tiers.specialist is required.");
    }

    // 3. Each referenced non-inherit alias passes adapter validation (unless skipped).
    if (!config.skip_validation_pings) {
      for (const alias of referenced) {
        const entry = config.models[alias];
        if (!entry || entry.provider === "inherit") continue;
        const adapter = this.adapters.get(entry.provider);
        if (!adapter || this.adapters.destinationError(entry)) continue;
        const res = await adapter.validate(entry);
        if (!res.ok) {
          errors.push(`Model "${alias}" (${entry.provider}) failed validation: ${res.error}`);
        }
      }
    }

    // 4. No fallback loops (A -> B -> A).
    const cycles = detectFallbackCycles(config.fallbacks ?? {});
    for (const cycle of cycles) {
      errors.push(`Fallback loop detected: ${cycle.join(" -> ")}.`);
    }

    // 5. If privacy.default_private is true, at least one private-tagged model exists.
    if (config.privacy?.default_private) {
      const privateModels = Object.values(config.models).filter((m) => (m.tags ?? []).includes("private"));
      if (privateModels.length === 0) {
        errors.push('privacy.default_private is true, but no model in the registry is tagged "private".');
      }
    }

    // 6. Combined max_concurrent limits sanity vs max_concurrent_specialists.
    const explicitCaps = Object.entries(config.models)
      .filter(([, m]) => typeof m.limits?.max_concurrent === "number")
      .map(([, m]) => m.limits!.max_concurrent!);
    if (explicitCaps.length > 0 && explicitCaps.every((c) => c < limits.max_concurrent_specialists)) {
      const sum = explicitCaps.reduce((a, b) => a + b, 0);
      if (sum < limits.max_concurrent_specialists) {
        warnings.push(
          `Combined explicit model max_concurrent (${sum}) is lower than max_concurrent_specialists (${limits.max_concurrent_specialists}); excess tasks will queue.`
        );
      }
    }

    // 7. If host is used and client lacks sampling, host_model_fallback should be set.
    const usesHost = Array.from(referenced).some((a) => config.models[a]?.provider === "inherit");
    const samplingSupported = this.inheritAdapter?.supportsSampling() ?? false;
    if (usesHost && !samplingSupported && !config.host_model_fallback) {
      warnings.push(
        'Host alias ("inherit") is bound, and the MCP client does not advertise sampling. Set host_model_fallback or rely on the host calling tools directly.'
      );
    }

    // Assisted mode requires a non-empty model pool (or at least one in_pool model)
    if (config.model_selection === "assisted") {
      const pool = this.getApprovedPool(config);
      if (pool.length === 0) {
        errors.push('model_selection is "assisted", but model_pool is empty.');
      }
    }

    return { errors, warnings };
  }

  getApprovedPool(config: SwarmConfig): string[] {
    if (config.model_pool && config.model_pool.length > 0) {
      return config.model_pool.filter((a) => Boolean(config.models[a]));
    }
    return Object.entries(config.models)
      .filter(([, m]) => m.in_pool === true)
      .map(([alias]) => alias);
  }

  /**
   * Resolves an agent (+ optional task) to a concrete alias using strict precedence:
   * task override > role > team (lead/specialist) > assisted assignment > tier default > global default
   */
  resolve(
    config: SwarmConfig,
    agent: AgentTarget,
    taskModelOverride?: string,
    requirements: ResolutionRequirements = {},
    excludeAliases: Set<string> = new Set()
  ): ResolutionResult {
    const candidates: Array<{ alias: string; reason: string }> = [];
    const bindings = config.model_bindings;
    let hintIsPrimary = false;

    if (taskModelOverride) {
      candidates.push({ alias: taskModelOverride, reason: "task override" });
    }
    if (agent.tier === "specialist" && agent.role_id && bindings.roles?.[agent.role_id]) {
      candidates.push({ alias: bindings.roles[agent.role_id], reason: `role binding (${agent.role_id})` });
    }
    if (agent.team_id && bindings.teams?.[agent.team_id]) {
      const tb = bindings.teams[agent.team_id];
      const teamAlias = agent.tier === "team_lead" ? tb.team_lead : agent.tier === "specialist" ? tb.specialist : undefined;
      if (teamAlias) {
        candidates.push({ alias: teamAlias, reason: `team binding (${agent.team_id}.${agent.tier})` });
      }
    }
    if (config.model_selection === "assisted" && agent.assigned_model) {
      candidates.push({ alias: agent.assigned_model, reason: "assisted plan assignment" });
    }
    // Profile model_hint in static mode when no explicit role/team binding exists (MODEL_ROUTING.md §4.3)
    if (
      config.model_selection === "static" &&
      config.model_hints !== false &&
      candidates.length === 0 &&
      agent.tier === "specialist" &&
      agent.model_hint
    ) {
      const hinted = findCheapestByTag(config.models, agent.model_hint, requirements.private_only);
      if (hinted) {
        candidates.push({ alias: hinted, reason: `profile model_hint (${agent.model_hint})` });
        hintIsPrimary = true;
      }
    }
    const tierAlias =
      agent.tier === "orchestrator"
        ? bindings.tiers.orchestrator ?? "host"
        : agent.tier === "team_lead"
          ? bindings.tiers.team_lead ?? "host"
          : bindings.tiers.specialist;
    if (tierAlias) {
      candidates.push({ alias: tierAlias, reason: `tier default (${agent.tier})` });
    }
    if (config.global_default) {
      candidates.push({ alias: config.global_default, reason: "global default" });
    }

    const primaryObj = candidates[0];
    if (!primaryObj) {
      throw new NoCapableModelError(`No model binding found for tier=${agent.tier}`, [], requirements);
    }

    const skipped: Array<{ alias: string; reason: string }> = [];
    const effectivePrivate = Boolean(requirements.private_only || config.privacy?.default_private);

    // Evaluate one primary candidate through its full fallback chain, returning
    // the first capable model or null when the chain is exhausted. Every alias
    // still passes the same fail-closed registry/privacy/sampling/capability/
    // cost checks; skips are accumulated for auditing and error reporting.
    const attempt = (primary: { alias: string; reason: string }): ResolutionResult | null => {
      // Build deduplicated chain: primary -> host_model_fallback (if inherit unsupported) -> fallbacks -> global_default
      const rawChain = routeOf(config, primary.alias, this.inheritAdapter?.supportsSampling() ?? false);

      const allowed = requirements.review_aliases;
      const chain = allowed
        ? [...new Set([...rawChain.filter(a => allowed.includes(a)), ...allowed])]
        : Array.from(new Set(rawChain));

      for (const alias of chain) {
        if (excludeAliases.has(alias)) {
          skipped.push({ alias, reason: "already attempted/excluded" });
          continue;
        }
        const entry = config.models[alias];
        if (!entry) {
          skipped.push({ alias, reason: "not in registry" });
          continue;
        }
        if (effectivePrivate && !(entry.tags ?? []).includes("private")) {
          skipped.push({ alias, reason: 'task is private; model lacks "private" tag' });
          continue;
        }
        if (entry.provider === "inherit" && !(this.inheritAdapter?.supportsSampling() ?? false)) {
          skipped.push({ alias, reason: "host client lacks MCP sampling" });
          continue;
        }
        const adapter = this.adapters.get(entry.provider);
        if (!adapter) {
          skipped.push({ alias, reason: `no adapter for provider "${entry.provider}"` });
          continue;
        }
        const caps = adapter.capabilities(entry);
        const neededTokens = (requirements.estimated_tokens ?? 0) + (requirements.max_output_tokens ?? 0);
        if (neededTokens > 0 && neededTokens > caps.context_window) {
          skipped.push({
            alias,
            reason: `context_exceeded (${neededTokens} > ${caps.context_window})`,
          });
          continue;
        }
        if (requirements.needs_vision && !caps.vision) {
          skipped.push({ alias, reason: "missing vision capability" });
          continue;
        }
        if (requirements.needs_tools && !caps.tool_calling) {
          skipped.push({ alias, reason: "missing tool_calling capability" });
          continue;
        }
        if (requirements.max_cost_tier !== undefined && (entry.cost_tier ?? 1) > requirements.max_cost_tier) {
          skipped.push({ alias, reason: `cost_tier ${entry.cost_tier ?? 1} exceeds max ${requirements.max_cost_tier}` });
          continue;
        }
        return {
          primary: primary.alias,
          selected: alias,
          chain,
          skipped,
          reason: alias === primary.alias ? primary.reason : `fallback from ${primary.alias} (${primary.reason})`,
        };
      }
      return null;
    };

    const first = attempt(primaryObj);
    if (first) return first;

    // A profile model_hint is a soft preference, not a binding: when the hinted
    // model and its fallback chain cannot run (e.g. it matched the unavailable
    // host), fall through to the next candidate (tier default / global default)
    // so a capable bound model still executes and preview agrees with execution.
    // Explicit bindings (task override, role, team, assisted assignment) remain
    // fail-closed and never fall through to lower-precedence candidates.
    if (hintIsPrimary) {
      for (let i = 1; i < candidates.length; i++) {
        const next = attempt(candidates[i]);
        if (next) return next;
      }
    }

    throw new NoCapableModelError(
      `No capable model available for ${agent.tier} (team=${agent.team_id ?? "-"}, role=${agent.role_id ?? "-"}). Tried: ${skipped.map((s) => `${s.alias} [${s.reason}]`).join("; ")}`,
      skipped,
      requirements
    );
  }

  /**
   * Validates assisted-mode model selections in a SwarmPlan (MODEL_ROUTING.md §4.2):
   * 1. Rejects any alias not in the approved pool.
   * 2. Rejects assignments exceeding projected cost_ceiling (accounting for max_review_rounds).
   * Privacy/capability eligibility is not checked here; it is enforced fail-closed
   * by resolve() at preview/execution time so an ineligible assignment can never
   * silently fall through to a lower-precedence model.
   */
  validateAssistedPlan(config: SwarmConfig, plan: SwarmPlan): { errors: string[]; projected_cost: number } {
    const errors: string[] = [];
    if (config.model_selection !== "assisted") {
      return { errors, projected_cost: 0 };
    }

    const pool = new Set(this.getApprovedPool(config));
    const reviewRounds = Math.max(1, config.limits?.max_review_rounds ?? DEFAULT_LIMITS.max_review_rounds);
    let projectedCost = 0;

    for (const team of plan.teams) {
      if (team.lead_model) {
        if (!pool.has(team.lead_model)) {
          errors.push(`Team "${team.team_id}" lead_model "${team.lead_model}" is not in the approved model_pool [${Array.from(pool).join(", ")}].`);
        } else {
          projectedCost += estimateModelCost(config, team.lead_model, 1 + reviewRounds * 0.5);
        }
      }
      for (const spec of team.specialists) {
        if (spec.model) {
          if (!pool.has(spec.model)) {
            errors.push(`Team "${team.team_id}" specialist "${spec.role_id}" model "${spec.model}" is not in the approved model_pool [${Array.from(pool).join(", ")}].`);
          } else {
            projectedCost += estimateModelCost(config, spec.model, Math.max(1, spec.count));
          }
        }
      }
    }

    const ceiling = config.budgets?.cost_ceiling;
    if (typeof ceiling === "number" && ceiling > 0 && projectedCost > ceiling) {
      errors.push(
        `Projected assisted-mode cost (${projectedCost.toFixed(2)} units) exceeds cost_ceiling (${ceiling}). Assign cheaper models or raise budgets.cost_ceiling.`
      );
    }

    return { errors, projected_cost: Number(projectedCost.toFixed(2)) };
  }
}

/** Every alias a binding can lead to, in the order resolve tries them: its fallbacks, then the global default. */
export function routeOf(config: SwarmConfig, alias: string, samplingSupported: boolean): string[] {
  const route: string[] = [];
  const add = (name: string) => {
    route.push(name);
    if (config.models[name]?.provider === "inherit" && !samplingSupported && config.host_model_fallback) route.push(config.host_model_fallback);
  };
  add(alias);
  for (const next of config.fallbacks?.[alias] ?? []) add(next);
  if (config.global_default) route.push(config.global_default);
  return [...new Set(route)];
}

export function findCheapestByTag(
  models: Record<string, ModelEntry>,
  tag: string,
  privateOnly?: boolean
): string | undefined {
  const matches = Object.entries(models).filter(([, m]) => {
    const tags = m.tags ?? [];
    if (!tags.includes(tag)) return false;
    if (privateOnly && !tags.includes("private")) return false;
    return true;
  });
  if (matches.length === 0) return undefined;
  matches.sort((a, b) => (a[1].cost_tier ?? 1) - (b[1].cost_tier ?? 1));
  return matches[0][0];
}

export function detectFallbackCycles(fallbacks: Record<string, string[]>): string[][] {
  const cycles: string[][] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];

  const dfs = (node: string) => {
    visiting.add(node);
    stack.push(node);
    for (const next of fallbacks[node] ?? []) {
      if (visiting.has(next)) {
        const idx = stack.indexOf(next);
        cycles.push([...stack.slice(idx), next]);
      } else if (!visited.has(next)) {
        dfs(next);
      }
    }
    stack.pop();
    visiting.delete(node);
    visited.add(node);
  };

  for (const node of Object.keys(fallbacks)) {
    if (!visited.has(node)) dfs(node);
  }
  return cycles;
}
