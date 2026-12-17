import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  AgentInstance,
  BudgetSnapshot,
  Complexity,
  ContractChangeRequest,
  FinalDeliverable,
  InterfaceContract,
  ModelEntry,
  PlannedTeam,
  RoleProfile,
  SpecialistEnvelope,
  SwarmConfig,
  SwarmLimits,
  SwarmMessage,
  SwarmPlan,
  SwarmRecord,
  TaskRecord,
  TaskSpec,
  TeamDeliverable,
  TeamState,
  Tier,
} from "../types.js";
import type { AdapterRegistry, InheritAdapter } from "../adapters/index.js";
import { ProfileRegistry } from "../profiles/registry.js";
import {
  SPECIALIST_ENVELOPE_SCHEMA,
  assembleOrchestratorPrompt,
  assembleReviewerPrompt,
  assembleSpecialistPrompt,
  assembleTeamLeadPrompt,
  buildModelCatalogText,
  buildUnknownDomainMetaPrompt,
} from "../prompts/assembler.js";
import { buildDataDisclosure, redactSecrets, trackSecretEnvVar, validateApiKeyEnvName, validateBaseUrl, validateSafeIdentifier } from "../security.js";
import { BudgetTracker, CallPipeline } from "../routing/pipeline.js";
import { DEFAULT_LIMITS, ModelRouter, normalizeSwarmConfig } from "../routing/router.js";

function nowIso(): string {
  return new Date().toISOString();
}

function shortId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
}

export class SwarmCoordinator {
  public readonly profiles: ProfileRegistry;
  public readonly adapters: AdapterRegistry;
  public readonly router: ModelRouter;
  public readonly pipeline: CallPipeline;

  private swarms = new Map<string, SwarmRecord>();
  private budgets = new Map<string, BudgetTracker>();
  private globalModels: Record<string, ModelEntry> = {
    host: { provider: "inherit", alias: "host", cost_tier: 3, tags: ["general", "reasoning", "host"] },
  };
  private globalBindings: SwarmConfig["model_bindings"] = {
    tiers: { orchestrator: "host", team_lead: "host", specialist: "" },
    teams: {},
    roles: {},
  };

  constructor(opts: {
    adapters: AdapterRegistry;
    inheritAdapter?: InheritAdapter;
    profiles?: ProfileRegistry;
    initialModels?: Record<string, ModelEntry>;
  }) {
    this.adapters = opts.adapters;
    this.profiles = opts.profiles ?? new ProfileRegistry();
    this.router = new ModelRouter(opts.adapters, opts.inheritAdapter);
    this.pipeline = new CallPipeline(opts.adapters, this.router);
    if (opts.initialModels) {
      for (const [alias, entry] of Object.entries(opts.initialModels)) {
        trackSecretEnvVar(entry.api_key_env);
        this.globalModels[alias] = { ...entry, alias };
      }
    }
  }

  getSwarm(swarmId: string): SwarmRecord {
    const sw = this.swarms.get(swarmId);
    if (!sw) throw new Error(`Unknown swarm_id "${swarmId}".`);
    return sw;
  }

  listSwarms(): string[] {
    return Array.from(this.swarms.keys());
  }

  getBudget(swarmId: string): BudgetSnapshot {
    const sw = this.getSwarm(swarmId);
    const tracker = this.budgets.get(swarmId)!;
    return tracker.snapshot(sw.config);
  }

  async registerModel(
    alias: string,
    entry: Omit<ModelEntry, "alias">,
    opts?: { skip_validate?: boolean; swarm_id?: string }
  ): Promise<{ ok: boolean; alias: string; entry: ModelEntry; validation_warning?: string }> {
    const idErr = validateSafeIdentifier(alias, "Model alias");
    if (idErr) throw new Error(idErr);
    const envErr = validateApiKeyEnvName(entry.api_key_env);
    if (envErr) throw new Error(envErr);
    const urlErr = validateBaseUrl(entry.base_url);
    if (urlErr) throw new Error(urlErr);
    if (!this.adapters.has(entry.provider)) {
      throw new Error(`Unknown provider "${entry.provider}". Registered: ${this.adapters.list().join(", ")}.`);
    }
    if (entry.provider !== "inherit" && !entry.model) {
      throw new Error(`Model "${alias}" requires a "model" field.`);
    }
    trackSecretEnvVar(entry.api_key_env);
    const full: ModelEntry = { ...entry, alias };

    let warning: string | undefined;
    if (!opts?.skip_validate && entry.provider !== "inherit") {
      const adapter = this.adapters.get(entry.provider)!;
      const res = await adapter.validate(full);
      if (!res.ok) {
        warning = res.error;
      }
    }

    this.globalModels[alias] = full;
    if (opts?.swarm_id) {
      const sw = this.getSwarm(opts.swarm_id);
      sw.config.models[alias] = full;
      if (full.in_pool && sw.config.model_pool && !sw.config.model_pool.includes(alias)) {
        sw.config.model_pool.push(alias);
      }
      sw.updated_at = nowIso();
    }
    return { ok: true, alias, entry: full, validation_warning: warning };
  }

  listModels(swarmId?: string): Array<Record<string, unknown>> {
    const models = swarmId ? this.getSwarm(swarmId).config.models : this.globalModels;
    const snap = swarmId ? this.getBudget(swarmId) : null;
    const pool = swarmId ? new Set(this.router.getApprovedPool(this.getSwarm(swarmId).config)) : null;

    return Object.entries(models).map(([alias, entry]) => {
      const adapter = this.adapters.get(entry.provider);
      const caps = adapter ? adapter.capabilities(entry) : null;
      const envSet =
        entry.provider === "inherit"
          ? true
          : !entry.api_key_env
            ? entry.provider === "openai_compatible"
            : Boolean(process.env[entry.api_key_env]);
      return {
        alias,
        provider: entry.provider,
        model: entry.model ?? "host (sampling)",
        api_key_env: entry.api_key_env ?? null,
        api_key_configured: envSet,
        base_url: entry.base_url ?? null,
        tags: entry.tags ?? [],
        cost_tier: entry.cost_tier ?? 1,
        context_window: caps?.context_window ?? entry.context_window ?? null,
        capabilities: caps,
        in_pool: pool ? pool.has(alias) : Boolean(entry.in_pool),
        limits: entry.limits ?? null,
        usage: snap?.by_alias[alias] ?? null,
      };
    });
  }

  setBinding(params: {
    swarm_id?: string;
    scope: "tier" | "team" | "role";
    target: string;
    agent_tier?: "team_lead" | "specialist";
    alias: string;
  }): { ok: boolean; bindings: SwarmConfig["model_bindings"] } {
    const sw = params.swarm_id ? this.getSwarm(params.swarm_id) : null;
    const models = sw ? sw.config.models : this.globalModels;
    const bindings = sw ? sw.config.model_bindings : this.globalBindings;

    if (!models[params.alias]) {
      throw new Error(`Unknown model alias "${params.alias}". Register it first via swarm_register_model.`);
    }

    if (params.scope === "team") {
      const tErr = validateSafeIdentifier(params.target, "team_id");
      if (tErr) throw new Error(tErr);
    } else if (params.scope === "role") {
      const rErr = validateSafeIdentifier(params.target, "role_id");
      if (rErr) throw new Error(rErr);
    }

    if (params.scope === "tier") {
      if (params.target !== "orchestrator" && params.target !== "team_lead" && params.target !== "specialist") {
        throw new Error(`Invalid tier "${params.target}". Use orchestrator, team_lead, or specialist.`);
      }
      bindings.tiers[params.target] = params.alias;
    } else if (params.scope === "team") {
      if (!params.agent_tier) throw new Error('agent_tier ("team_lead" | "specialist") is required when scope is "team".');
      bindings.teams = bindings.teams ?? {};
      bindings.teams[params.target] = bindings.teams[params.target] ?? {};
      bindings.teams[params.target][params.agent_tier] = params.alias;
    } else {
      bindings.roles = bindings.roles ?? {};
      bindings.roles[params.target] = params.alias;
    }

    if (sw) {
      this.logDecision(sw, "user", "routing", `Updated ${params.scope} binding ${params.target} -> ${params.alias}`, "Mid-run rebinding applies to tasks not yet dispatched.");
      sw.updated_at = nowIso();
    }

    return { ok: true, bindings: structuredClone(bindings) };
  }

  async initSwarm(input: {
    request: string;
    profile_hint?: string;
    complexity?: Complexity | "auto";
    specialist_model?: {
      provider: string;
      model: string;
      api_key_env?: string | null;
      base_url?: string;
      temperature?: number;
      max_tokens?: number;
      tags?: string[];
      cost_tier?: number;
      context_window?: number;
    };
    models?: Record<string, ModelEntry>;
    model_bindings?: SwarmConfig["model_bindings"];
    fallbacks?: Record<string, string[]>;
    global_default?: string;
    host_model_fallback?: string;
    model_selection?: "static" | "assisted";
    model_pool?: string[];
    budgets?: SwarmConfig["budgets"];
    prompt_adapters?: SwarmConfig["prompt_adapters"];
    privacy?: SwarmConfig["privacy"];
    retry?: SwarmConfig["retry"];
    limits?: SwarmConfig["limits"];
    constraints?: SwarmRecord["constraints"];
    reference_material?: string[];
    skip_validation_pings?: boolean;
    checkpoint_path?: string;
  }): Promise<{
    swarm_id: string;
    phase: string;
    classification: SwarmRecord["classification"];
    orchestrator_prompt: string;
    meta_prompt?: string;
    suggested_plan?: SwarmPlan;
    data_disclosure: Record<string, string[]>;
    warnings: string[];
    limits: SwarmLimits;
  }> {
    const mergedModels = { ...this.globalModels, ...(input.models ?? {}) };
    const config = normalizeSwarmConfig({
      models: mergedModels,
      model_bindings: input.model_bindings,
      specialist_model: input.specialist_model,
      fallbacks: input.fallbacks,
      global_default: input.global_default,
      host_model_fallback: input.host_model_fallback,
      model_selection: input.model_selection ?? "static",
      model_pool: input.model_pool,
      budgets: input.budgets,
      prompt_adapters: input.prompt_adapters,
      privacy: input.privacy,
      retry: input.retry,
      limits: {
        ...DEFAULT_LIMITS,
        ...(input.limits ?? {}),
        ...(input.constraints?.max_teams ? { max_teams: input.constraints.max_teams } : {}),
        ...(input.constraints?.token_budget_total ? { token_budget_total: input.constraints.token_budget_total } : {}),
      },
      skip_validation_pings: input.skip_validation_pings ?? false,
    });

    const limits: SwarmLimits = { ...DEFAULT_LIMITS, ...(config.limits ?? {}) };

    // Run 7-point validation checklist and report ALL failures together
    const { errors, warnings } = await this.router.validateConfig(config);
    if (errors.length > 0) {
      throw new Error(`swarm_init validation failed (${errors.length} issue(s)):\n- ${errors.join("\n- ")}`);
    }

    const swarmId = shortId("sw");
    const classification = this.profiles.classify(input.request, input.profile_hint, input.complexity ?? "auto");
    const profile = classification.requires_meta_prompt ? undefined : this.profiles.get(classification.profile_id);

    const pool = this.router.getApprovedPool(config);
    const orchPrompt = assembleOrchestratorPrompt({
      profile,
      domain: classification.domain,
      userRequest: input.request,
      limits,
      specialistModelAlias: config.model_bindings.tiers.specialist,
      assistedMode: config.model_selection === "assisted",
      modelCatalog: config.model_selection === "assisted" ? buildModelCatalogText(config.models, pool) : undefined,
      costCeiling: config.budgets?.cost_ceiling,
    });

    const disclosure = buildDataDisclosure(config.models, config.model_bindings, config.model_selection === "assisted" ? pool : undefined);

    const orchestrator: AgentInstance = {
      agent_id: `${swarmId}_orchestrator`,
      tier: "orchestrator",
      role_id: "orchestrator",
      title: profile?.orchestrator_title ?? "Overall Supervisor",
      persona: profile?.orchestrator_persona ?? "",
      skills: ["planning", "contracting", "integration", "review"],
      resolved_alias: config.model_bindings.tiers.orchestrator ?? "host",
      tool_allowlist: [
        "swarm_plan", "swarm_spawn_team", "swarm_dispatch", "swarm_status",
        "swarm_review", "swarm_message", "swarm_contract_update", "swarm_merge", "swarm_terminate",
      ],
      system_prompt: orchPrompt,
      status: "idle",
    };

    let safeCheckpointPath: string | undefined;
    if (input.checkpoint_path) {
      safeCheckpointPath = resolveSafeCheckpointPath(input.checkpoint_path);
    }

    const record: SwarmRecord = {
      swarm_id: swarmId,
      request: input.request,
      phase: "CLASSIFY",
      config,
      limits,
      classification,
      reference_material: input.reference_material ?? [],
      constraints: input.constraints,
      orchestrator,
      teams: {},
      tasks: {},
      blackboard: {
        contracts: {},
        contract_change_requests: [],
        style_guide: {},
        decisions: [],
        issues: [],
        messages: [],
        kv: {},
      },
      events: [],
      call_logs: [],
      data_disclosure: disclosure,
      created_at: nowIso(),
      updated_at: nowIso(),
      checkpoint_path: safeCheckpointPath,
    };

    this.swarms.set(swarmId, record);
    this.budgets.set(swarmId, new BudgetTracker());

    this.logDecision(record, "orchestrator", "classification", `Classified as ${classification.profile_id} (${classification.complexity})`, classification.rationale);
    this.emit(record, "swarm_initialized", { classification, data_disclosure: disclosure });

    let suggestedPlan: SwarmPlan | undefined;
    let metaPrompt: string | undefined;
    if (profile) {
      suggestedPlan = this.profiles.buildSuggestedPlan(
        swarmId,
        profile,
        input.request,
        classification.complexity,
        limits.max_teams,
        limits.max_specialists_per_team,
        input.constraints?.must_include_teams,
        input.constraints?.must_exclude_teams
      );
    } else {
      metaPrompt = buildUnknownDomainMetaPrompt(input.request);
    }

    this.checkpoint(record);

    return {
      swarm_id: swarmId,
      phase: record.phase,
      classification,
      orchestrator_prompt: orchPrompt,
      meta_prompt: metaPrompt,
      suggested_plan: suggestedPlan,
      data_disclosure: disclosure,
      warnings,
      limits,
    };
  }

  submitPlan(plan: SwarmPlan, opts?: { strict_staffing?: boolean }): {
    ok: boolean;
    swarm_id: string;
    phase: string;
    team_count: number;
    total_specialists: number;
    projected_assisted_cost: number;
    warnings: string[];
    plan: SwarmPlan;
  } {
    const sw = this.getSwarm(plan.swarm_id);
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!plan.teams || plan.teams.length === 0) {
      errors.push("SwarmPlan must contain at least one team.");
    }
    if (plan.teams.length > sw.limits.max_teams) {
      errors.push(`SwarmPlan has ${plan.teams.length} teams, exceeding max_teams (${sw.limits.max_teams}).`);
    }

    const teamIds = new Set<string>();
    let totalSpecialists = 0;

    for (const t of plan.teams) {
      const tErr = validateSafeIdentifier(t.team_id, "team_id");
      if (tErr) errors.push(tErr);
      if (teamIds.has(t.team_id)) errors.push(`Duplicate team_id "${t.team_id}".`);
      teamIds.add(t.team_id);

      const count = t.specialists.reduce((acc, s) => acc + Math.max(0, s.count), 0);
      totalSpecialists += count;
      if (count === 0) {
        errors.push(`Team "${t.team_id}" must have at least 1 specialist.`);
      }
      if (count > sw.limits.max_specialists_per_team) {
        errors.push(`Team "${t.team_id}" has ${count} specialists, exceeding max_specialists_per_team (${sw.limits.max_specialists_per_team}).`);
      }

      if (sw.config.model_selection === "static") {
        if (t.lead_model) {
          warnings.push(`Team "${t.team_id}" set lead_model="${t.lead_model}", which is ignored in static mode.`);
        }
        for (const s of t.specialists) {
          if (s.model) {
            warnings.push(`Team "${t.team_id}" specialist "${s.role_id}" set model="${s.model}", which is ignored in static mode.`);
          }
        }
      }
    }

    // Check must_include / must_exclude constraints
    for (const reqTeam of sw.constraints?.must_include_teams ?? []) {
      if (!teamIds.has(reqTeam)) errors.push(`Required team "${reqTeam}" (must_include_teams) is missing from plan.`);
    }
    for (const excTeam of sw.constraints?.must_exclude_teams ?? []) {
      if (teamIds.has(excTeam)) errors.push(`Excluded team "${excTeam}" (must_exclude_teams) must not be in plan.`);
    }

    // Check contracts reference valid teams
    for (const c of plan.contracts ?? []) {
      const cErr = validateSafeIdentifier(c.contract_id, "contract_id");
      if (cErr) errors.push(cErr);
      if (!teamIds.has(c.from_team)) errors.push(`Contract "${c.contract_id}" references unknown from_team "${c.from_team}".`);
      if (!teamIds.has(c.to_team)) errors.push(`Contract "${c.contract_id}" references unknown to_team "${c.to_team}".`);
    }

    // Validate assisted mode choices against pool & budget
    const assistedCheck = this.router.validateAssistedPlan(sw.config, plan);
    errors.push(...assistedCheck.errors);

    // Check staffing adequacy against profile minimum staffing floors
    const profile = plan.profile_id ? this.profiles.get(plan.profile_id) : this.profiles.get(sw.classification.profile_id);
    const minFloor = profile?.min_staffing?.[plan.complexity];
    if (minFloor) {
      const effectiveMinTeams = Math.min(minFloor.min_teams, sw.limits.max_teams);
      if (plan.teams.length < effectiveMinTeams) {
        const msg = `Plan has ${plan.teams.length} team(s), below recommended minimum (${effectiveMinTeams}) for ${plan.complexity} complexity in "${profile!.profile_id}".`;
        if (opts?.strict_staffing) errors.push(msg);
        else warnings.push(msg);
      }
      if (totalSpecialists < minFloor.min_specialists) {
        const msg = `Plan has ${totalSpecialists} specialist(s), below recommended minimum (${minFloor.min_specialists}) for ${plan.complexity} complexity in "${profile!.profile_id}".`;
        if (opts?.strict_staffing) errors.push(msg);
        else warnings.push(msg);
      }
    }

    if (errors.length > 0) {
      throw new Error(`SwarmPlan validation failed (${errors.length} issue(s)):\n- ${errors.join("\n- ")}`);
    }

    // Store plan, contracts, style guide on blackboard
    sw.blackboard.plan = structuredClone(plan);
    sw.blackboard.style_guide = structuredClone(plan.style_guide ?? {});
    sw.blackboard.contracts = {};
    for (const c of plan.contracts ?? []) {
      sw.blackboard.contracts[c.contract_id] = { ...structuredClone(c), version: c.version ?? 1 };
    }

    sw.teams = {};
    for (const t of plan.teams) {
      sw.teams[t.team_id] = {
        team_id: t.team_id,
        name: t.name ?? t.team_id,
        lead_title: t.lead_title,
        mandate: t.mandate,
        optional: Boolean(t.optional),
        status: "planned",
        specialists: [],
        consumes: [...t.consumes],
        produces: [...t.produces],
        owns: t.owns ? [...t.owns] : [t.mandate],
        does_not_own: t.does_not_own ? [...t.does_not_own] : ["other teams' deliverables"],
        tasks: [],
      };
    }

    sw.phase = "CONTRACT";
    sw.updated_at = nowIso();

    this.logDecision(
      sw,
      "orchestrator",
      "planning",
      `Approved SwarmPlan with ${plan.teams.length} teams, ${totalSpecialists} specialists, ${(plan.contracts ?? []).length} contracts`,
      (plan.adaptation_notes ?? []).join(" | ") || "Plan validated against profile and limits."
    );
    this.emit(sw, "plan_approved", { teams: plan.teams.length, specialists: totalSpecialists });
    this.checkpoint(sw);

    return {
      ok: true,
      swarm_id: sw.swarm_id,
      phase: sw.phase,
      team_count: plan.teams.length,
      total_specialists: totalSpecialists,
      projected_assisted_cost: assistedCheck.projected_cost,
      warnings,
      plan,
    };
  }

  spawnTeam(swarmId: string, teamId?: string): {
    swarm_id: string;
    phase: string;
    spawned: Array<{
      team_id: string;
      lead: { agent_id: string; title: string; resolved_alias: string };
      specialists: Array<{ agent_id: string; role_id: string; title: string; resolved_alias: string }>;
      lead_prompt: string;
    }>;
  } {
    const sw = this.getSwarm(swarmId);
    const plan = sw.blackboard.plan;
    if (!plan) throw new Error("No SwarmPlan submitted yet. Call swarm_plan first.");

    const profile = plan.profile_id ? this.profiles.get(plan.profile_id) : this.profiles.get(sw.classification.profile_id);
    const targetTeams = teamId ? plan.teams.filter((t) => t.team_id === teamId) : plan.teams;
    if (targetTeams.length === 0) {
      throw new Error(`Team "${teamId}" not found in SwarmPlan.`);
    }

    const spawned: Array<{
      team_id: string;
      lead: { agent_id: string; title: string; resolved_alias: string };
      specialists: Array<{ agent_id: string; role_id: string; title: string; resolved_alias: string }>;
      lead_prompt: string;
    }> = [];

    for (const pt of targetTeams) {
      const state = sw.teams[pt.team_id];
      const tmpl = findTeamTemplate(profile, pt.team_id);

      const specialists: AgentInstance[] = [];
      for (const group of pt.specialists) {
        const sTmpl = tmpl?.specialists.find((s) => s.role_id === group.role_id);
        for (let i = 1; i <= group.count; i++) {
          const agentId = `${pt.team_id}_${group.role_id}_${i}`;
          const assignedModel = sw.config.model_selection === "assisted" ? group.model : undefined;
          const resolvedAlias = this.safeResolvePreview(sw.config, {
            tier: "specialist",
            team_id: pt.team_id,
            role_id: group.role_id,
            model_hint: sTmpl?.model_hint,
            assigned_model: assignedModel,
          });
          specialists.push({
            agent_id: agentId,
            tier: "specialist",
            team_id: pt.team_id,
            role_id: group.role_id,
            title: group.title ?? sTmpl?.title ?? group.role_id,
            persona: sTmpl?.persona ?? `Focused ${group.role_id} specialist.`,
            skills: sTmpl?.skills ?? [group.role_id],
            model_hint: sTmpl?.model_hint,
            assigned_model: assignedModel,
            resolved_alias: resolvedAlias,
            tool_allowlist: sTmpl?.tool_allowlist ?? [],
            system_prompt: "",
            status: "idle",
          });
        }
      }

      state.specialists = specialists;

      const teamContracts = Object.values(sw.blackboard.contracts).filter(
        (c) => c.from_team === pt.team_id || c.to_team === pt.team_id
      );

      const leadAssigned = sw.config.model_selection === "assisted" ? pt.lead_model : undefined;
      const leadAlias = this.safeResolvePreview(sw.config, {
        tier: "team_lead",
        team_id: pt.team_id,
        assigned_model: leadAssigned,
      });

      const leadPrompt = assembleTeamLeadPrompt({
        domain: plan.domain,
        missionSummary: sw.request,
        team: state,
        contracts: teamContracts,
        maxReviewRounds: sw.limits.max_review_rounds,
        styleGuide: sw.blackboard.style_guide,
        leadPersona: tmpl?.lead_persona,
      });

      state.lead = {
        agent_id: `${pt.team_id}_lead`,
        tier: "team_lead",
        team_id: pt.team_id,
        role_id: "team_lead",
        title: pt.lead_title,
        persona: tmpl?.lead_persona ?? "",
        skills: ["decomposition", "review", "coordination"],
        assigned_model: leadAssigned,
        resolved_alias: leadAlias,
        tool_allowlist: ["swarm_dispatch", "swarm_review", "swarm_message", "swarm_contract_update", "swarm_status"],
        system_prompt: leadPrompt,
        status: "idle",
      };

      state.status = "spawned";
      this.emit(sw, "team_spawned", {
        team_id: pt.team_id,
        lead_alias: leadAlias,
        specialist_count: specialists.length,
      });

      spawned.push({
        team_id: pt.team_id,
        lead: { agent_id: state.lead.agent_id, title: state.lead.title, resolved_alias: leadAlias },
        specialists: specialists.map((s) => ({
          agent_id: s.agent_id,
          role_id: s.role_id,
          title: s.title,
          resolved_alias: s.resolved_alias ?? "unresolved",
        })),
        lead_prompt: leadPrompt,
      });
    }

    sw.phase = "SPAWN";
    sw.updated_at = nowIso();
    this.checkpoint(sw);
    return { swarm_id: sw.swarm_id, phase: sw.phase, spawned };
  }

  async dispatchTask(params: {
    swarm_id: string;
    team_id: string;
    specialist_role: string;
    task: TaskSpec;
    agent_id?: string;
    execute?: boolean; // default true
  }): Promise<TaskRecord> {
    const sw = this.getSwarm(params.swarm_id);
    const team = sw.teams[params.team_id];
    if (!team) throw new Error(`Unknown team_id "${params.team_id}".`);
    if (team.specialists.length === 0) {
      throw new Error(`Team "${params.team_id}" has not been spawned yet. Call swarm_spawn_team first.`);
    }

    // Pick matching specialist instance (prefer idle instance of the requested role)
    let agent: AgentInstance | undefined;
    if (params.agent_id) {
      agent = team.specialists.find((s) => s.agent_id === params.agent_id);
    } else {
      const roleMatches = team.specialists.filter((s) => s.role_id === params.specialist_role);
      agent = roleMatches.find((s) => s.status === "idle") ?? roleMatches[0];
    }
    if (!agent) {
      throw new Error(
        `No specialist with role "${params.specialist_role}" in team "${params.team_id}". Available: ${team.specialists.map((s) => s.role_id).join(", ")}.`
      );
    }

    const taskId = shortId("task");
    const taskSpec: TaskSpec = { ...structuredClone(params.task) };

    // Check dependencies
    const unmetDeps = (taskSpec.depends_on ?? []).filter((depId) => {
      const dep = sw.tasks[depId];
      return !dep || dep.status !== "accepted";
    });

    const record: TaskRecord = {
      task_id: taskId,
      swarm_id: sw.swarm_id,
      team_id: team.team_id,
      specialist_role: params.specialist_role,
      agent_id: agent.agent_id,
      spec: taskSpec,
      status: unmetDeps.length > 0 ? "pending_deps" : "queued",
      review_rounds: 0,
      reviews: [],
      created_at: nowIso(),
      updated_at: nowIso(),
    };

    sw.tasks[taskId] = record;
    team.tasks.push(taskId);
    team.status = "active";
    sw.phase = "EXECUTE";
    sw.updated_at = nowIso();

    this.emit(sw, "task_dispatched", {
      task_id: taskId,
      team_id: team.team_id,
      agent_id: agent.agent_id,
      role_id: params.specialist_role,
      status: record.status,
    });

    // If caller wants queued/prompt-only execution or dependencies aren't met yet
    if (params.execute === false || unmetDeps.length > 0) {
      const resolved = this.safeResolvePreview(sw.config, agent, taskSpec.model);
      record.resolved_alias = resolved;
      const relevantContracts = Object.values(sw.blackboard.contracts).filter(
        (c) => c.from_team === team.team_id || c.to_team === team.team_id
      );
      const assembled = assembleSpecialistPrompt({
        agent,
        teamName: team.name,
        missionOneLiner: sw.request,
        task: taskSpec,
        conventions: sw.blackboard.style_guide,
        outOfScope: team.does_not_own,
        relevantContracts,
      });
      record.prompt_used = `${assembled.system}\n\n---\n\n${assembled.user}`;
      this.checkpoint(sw);
      return record;
    }

    await this.runTaskNow(sw, team, agent, record);
    return record;
  }

  private async runTaskNow(
    sw: SwarmRecord,
    team: TeamState,
    agent: AgentInstance,
    record: TaskRecord,
    priorFeedback?: string[]
  ): Promise<void> {
    const budget = this.budgets.get(sw.swarm_id)!;
    const snap = budget.snapshot(sw.config);

    if (record.spec.optional && snap.freeze_95_triggered) {
      record.status = "frozen_budget";
      record.updated_at = nowIso();
      this.addIssue(sw, "warning", team.team_id, `Optional task ${record.task_id} frozen due to >=95% budget usage.`);
      this.checkpoint(sw);
      return;
    }

    const relevantContracts = Object.values(sw.blackboard.contracts).filter(
      (c) => c.from_team === team.team_id || c.to_team === team.team_id
    );

    const previewAlias = this.safeResolvePreview(sw.config, agent, record.spec.model);
    const previewEntry = sw.config.models[previewAlias];
    const previewCaps = previewEntry && this.adapters.has(previewEntry.provider)
      ? this.adapters.get(previewEntry.provider)!.capabilities(previewEntry)
      : undefined;

    const assembled = assembleSpecialistPrompt({
      agent,
      teamName: team.name,
      missionOneLiner: sw.request,
      task: record.spec,
      conventions: sw.blackboard.style_guide,
      outOfScope: team.does_not_own,
      relevantContracts,
      priorFeedback,
      includeActionsConvention: previewCaps ? !previewCaps.tool_calling : false,
    });

    record.prompt_used = `${assembled.system}\n\n---\n\n${assembled.user}`;
    record.status = "running";
    agent.status = "working";
    record.updated_at = nowIso();

    const userContent: Array<{ type: "text"; text: string } | { type: "image"; media_type: string; data_base64: string }> = [
      { type: "text", text: assembled.user },
    ];
    for (const att of record.spec.attachments ?? []) {
      userContent.push({ type: "image", media_type: att.media_type, data_base64: att.data_base64 });
    }

    try {
      const result = await this.pipeline.execute({
        swarm_id: sw.swarm_id,
        config: sw.config,
        limits: sw.limits,
        budget,
        agent,
        task_id: record.task_id,
        task_model_override: record.spec.model,
        optional_work: record.spec.optional,
        requirements: {
          private_only: Boolean(record.spec.private || sw.config.privacy?.default_private),
          needs_vision: Boolean(record.spec.requires_vision || record.spec.attachments?.length),
        },
        request: {
          system: assembled.system,
          messages: [{ role: "user", content: userContent }],
          response_format: { type: "json", schema: record.spec.output_schema ?? SPECIALIST_ENVELOPE_SCHEMA },
          attachments: record.spec.attachments,
        },
        callbacks: {
          onEvent: (type, payload) => this.emit(sw, type, payload),
          onLog: (entry) => sw.call_logs.push(entry),
          onFallback: (info) => {
            this.logDecision(
              sw,
              "router",
              "routing",
              `Fallback ${info.from} -> ${info.to} on ${info.task_id ?? info.agent_id}`,
              `Reason: ${info.reason}`
            );
          },
          onBudgetThreshold: (level, bSnap) => {
            this.addIssue(
              sw,
              level === 95 ? "error" : "warning",
              "budget",
              level === 95
                ? "Budget reached >=95%: optional work frozen."
                : "Budget reached >=80%: monitor remaining spend.",
              `tokens=${bSnap.total_tokens}/${bSnap.token_budget_total}, cost=${bSnap.total_cost}/${bSnap.cost_ceiling}`
            );
          },
          toolExecutor: async (call) => {
            if (call.name === "swarm_message") {
              const args = call.input;
              return this.sendMessage({
                swarm_id: sw.swarm_id,
                from: agent.agent_id,
                to: String(args.to ?? "lead"),
                body: String(args.body ?? ""),
                subject: args.subject ? String(args.subject) : undefined,
              });
            }
            return { ok: false, error: `Tool "${call.name}" is not allowed for specialist ${agent.agent_id}.` };
          },
        },
      });

      const env = (result.parsed_json ?? {
        status: "complete",
        deliverable: { text: result.response.text },
        assumptions: [],
        needs: [],
        self_check: { passed: true, notes: "" },
      }) as SpecialistEnvelope;

      record.resolved_alias = result.produced_by.alias;
      record.produced_by = result.produced_by;
      record.envelope = env;
      record.raw_text = redactSecrets(result.response.text);
      record.error = undefined;

      if (env.status === "blocked") {
        record.status = "blocked";
        agent.status = "blocked";
        this.addIssue(sw, "blocker", agent.agent_id, `Task ${record.task_id} blocked`, `Needs: ${(env.needs ?? []).join("; ")}`);
      } else {
        record.status = "awaiting_review";
        agent.status = "idle";
      }
      record.updated_at = nowIso();
    } catch (e) {
      const msg = redactSecrets((e as Error).message);
      record.status = "failed";
      record.error = { code: "unknown", message: msg, retryable: false };
      agent.status = "failed";
      record.updated_at = nowIso();
      this.addIssue(sw, "error", agent.agent_id, `Task ${record.task_id} failed`, msg);
    }

    this.checkpoint(sw);
  }

  async reviewTask(params: {
    swarm_id: string;
    task_id: string;
    verdict: "accept" | "revise" | "reject";
    feedback?: string[];
    reviewer?: string;
    auto_redispatch?: boolean;
  }): Promise<{
    task: TaskRecord;
    escalated: boolean;
    message: string;
    unblocked_tasks: string[];
    reviewer_prompt_hint?: string;
  }> {
    const sw = this.getSwarm(params.swarm_id);
    const task = sw.tasks[params.task_id];
    if (!task) throw new Error(`Unknown task_id "${params.task_id}".`);
    const team = sw.teams[task.team_id];

    task.review_rounds += 1;
    task.reviews.push({
      round: task.review_rounds,
      reviewer: params.reviewer ?? `${team.team_id}_lead`,
      verdict: params.verdict,
      feedback: params.feedback ?? [],
      timestamp: nowIso(),
    });
    sw.phase = "REVIEW";

    let escalated = false;
    let message = "";
    const unblocked: string[] = [];

    if (params.verdict === "accept") {
      task.status = "accepted";
      message = `Task ${task.task_id} accepted on round ${task.review_rounds}.`;
      // Unblock dependent tasks
      for (const other of Object.values(sw.tasks)) {
        if (other.status === "pending_deps" && (other.spec.depends_on ?? []).includes(task.task_id)) {
          const stillWaiting = (other.spec.depends_on ?? []).some((id) => sw.tasks[id]?.status !== "accepted");
          if (!stillWaiting) {
            other.status = "queued";
            other.updated_at = nowIso();
            unblocked.push(other.task_id);
          }
        }
      }
    } else if (params.verdict === "revise") {
      if (task.review_rounds >= sw.limits.max_review_rounds) {
        task.status = "rejected";
        escalated = true;
        message = `Task ${task.task_id} hit max_review_rounds (${sw.limits.max_review_rounds}). Escalated to lead for reassignment or takeover.`;
        this.addIssue(sw, "warning", team.team_id, message, (params.feedback ?? []).join("; "));
        this.emit(sw, "review_failed", { task_id: task.task_id, rounds: task.review_rounds, escalated: true });
      } else {
        task.status = "revision_requested";
        message = `Task ${task.task_id} returned for revision (round ${task.review_rounds}/${sw.limits.max_review_rounds}).`;
        this.emit(sw, "review_failed", { task_id: task.task_id, rounds: task.review_rounds, escalated: false });
        if (params.auto_redispatch) {
          const agent = team.specialists.find((s) => s.agent_id === task.agent_id) ?? team.specialists[0];
          await this.runTaskNow(sw, team, agent, task, params.feedback);
        }
      }
    } else {
      task.status = "rejected";
      escalated = true;
      message = `Task ${task.task_id} rejected. Reassign to a different specialist or take over.`;
      this.addIssue(sw, "error", team.team_id, message, (params.feedback ?? []).join("; "));
      this.emit(sw, "review_failed", { task_id: task.task_id, rounds: task.review_rounds, escalated: true });
    }

    task.updated_at = nowIso();
    this.checkpoint(sw);

    return {
      task,
      escalated,
      message,
      unblocked_tasks: unblocked,
      reviewer_prompt_hint:
        task.envelope
          ? assembleReviewerPrompt({
              qaTitle: team.lead_title,
              criteria: task.spec.acceptance,
              deliverable: task.envelope.deliverable,
            })
          : undefined,
    };
  }

  /**
   * Enforces messaging rules mechanically (SWARM_MCP.md §5.4):
   * - Specialists message ONLY their lead.
   * - Leads message their specialists, the orchestrator, and contract-paired leads only.
   * - Orchestrator can message any lead or team.
   */
  sendMessage(params: {
    swarm_id: string;
    from: string;
    to: string;
    body: string;
    subject?: string;
    contract_id?: string;
  }): SwarmMessage {
    const sw = this.getSwarm(params.swarm_id);
    const sender = this.identifyParticipant(sw, params.from);
    const safeBody = redactSecrets(params.body);

    let channel: SwarmMessage["channel"] = "system";
    let resolvedTo = params.to;
    let toTier: Tier | "team" | undefined;
    let toTeam: string | undefined;
    let usedContractId = params.contract_id;

    if (sender.tier === "specialist") {
      const leadId = `${sender.team_id}_lead`;
      if (params.to !== "lead" && params.to !== leadId) {
        throw new Error(
          `Messaging rule violation: specialist "${params.from}" may ONLY message their own lead ("${leadId}" or "lead"), not "${params.to}".`
        );
      }
      resolvedTo = leadId;
      toTier = "team_lead";
      toTeam = sender.team_id;
      channel = "intra_team";
    } else if (sender.tier === "team_lead") {
      if (params.to === "orchestrator" || params.to === sw.orchestrator?.agent_id) {
        resolvedTo = sw.orchestrator?.agent_id ?? "orchestrator";
        toTier = "orchestrator";
        channel = "lead_orchestrator";
      } else {
        const target = this.identifyParticipant(sw, params.to);
        if (target.tier === "specialist" && target.team_id === sender.team_id) {
          toTier = "specialist";
          toTeam = target.team_id;
          channel = "intra_team";
        } else if (target.tier === "team_lead" && target.team_id && target.team_id !== sender.team_id) {
          // Direct lead-to-lead allowed ONLY for pairs named in a contract
          const contract = Object.values(sw.blackboard.contracts).find(
            (c) =>
              (!params.contract_id || c.contract_id === params.contract_id) &&
              ((c.from_team === sender.team_id && c.to_team === target.team_id) ||
                (c.from_team === target.team_id && c.to_team === sender.team_id))
          );
          if (!contract) {
            throw new Error(
              `Messaging rule violation: lead "${params.from}" cannot directly message "${params.to}" because no interface contract connects "${sender.team_id}" and "${target.team_id}". Escalate through the orchestrator.`
            );
          }
          toTier = "team_lead";
          toTeam = target.team_id;
          channel = "contract";
          usedContractId = contract.contract_id;
        } else {
          throw new Error(
            `Messaging rule violation: lead "${params.from}" cannot message "${params.to}".`
          );
        }
      }
    } else if (sender.tier === "orchestrator" || sender.tier === "user") {
      channel = "lead_orchestrator";
      if (params.to.startsWith("team:")) {
        toTier = "team";
        toTeam = params.to.slice(5);
      } else {
        const target = this.tryIdentifyParticipant(sw, params.to);
        if (target) {
          toTier = target.tier === "user" ? undefined : target.tier;
          toTeam = target.team_id;
        }
      }
    }

    const msg: SwarmMessage = {
      message_id: shortId("msg"),
      swarm_id: sw.swarm_id,
      from: params.from,
      from_tier: sender.tier,
      from_team: sender.team_id,
      to: resolvedTo,
      to_tier: toTier,
      to_team: toTeam,
      channel,
      contract_id: usedContractId,
      subject: params.subject,
      body: safeBody,
      timestamp: nowIso(),
    };

    sw.blackboard.messages.push(msg);
    sw.updated_at = nowIso();
    this.emit(sw, "message_sent", { message_id: msg.message_id, from: msg.from, to: msg.to, channel });
    this.checkpoint(sw);
    return msg;
  }

  contractUpdate(params: {
    swarm_id: string;
    action: "propose" | "approve" | "reject";
    contract_id: string;
    request_id?: string;
    proposed_by?: string;
    reason?: string;
    changes?: Partial<InterfaceContract>;
    decision_notes?: string;
  }): { request: ContractChangeRequest; contract?: InterfaceContract; notified_teams: string[] } {
    const sw = this.getSwarm(params.swarm_id);

    if (params.action === "propose") {
      const existing = sw.blackboard.contracts[params.contract_id];
      if (!existing) throw new Error(`Unknown contract_id "${params.contract_id}".`);
      const req: ContractChangeRequest = {
        request_id: shortId("ccr"),
        contract_id: params.contract_id,
        proposed_by: params.proposed_by ?? existing.from_team,
        reason: params.reason ?? "Contract update requested",
        changes: params.changes ?? {},
        status: "pending",
        notified_teams: [existing.from_team, existing.to_team],
        created_at: nowIso(),
      };
      sw.blackboard.contract_change_requests.push(req);
      this.emit(sw, "contract_change_proposed", { request_id: req.request_id, contract_id: params.contract_id });
      this.checkpoint(sw);
      return { request: req, contract: existing, notified_teams: req.notified_teams };
    }

    const req = sw.blackboard.contract_change_requests.find(
      (r) => r.request_id === params.request_id || (r.contract_id === params.contract_id && r.status === "pending")
    );
    if (!req) throw new Error(`No pending contract change request found for "${params.request_id ?? params.contract_id}".`);

    req.status = params.action === "approve" ? "approved" : "rejected";
    req.decided_by = "orchestrator";
    req.decision_notes = params.decision_notes;
    req.decided_at = nowIso();

    const existing = sw.blackboard.contracts[req.contract_id];
    if (params.action === "approve" && existing) {
      const updated: InterfaceContract = {
        ...existing,
        ...req.changes,
        contract_id: existing.contract_id,
        version: (existing.version ?? 1) + 1,
      };
      sw.blackboard.contracts[existing.contract_id] = updated;
      const notified = Array.from(new Set([existing.from_team, existing.to_team, updated.from_team, updated.to_team]));
      req.notified_teams = notified;
      this.logDecision(sw, "orchestrator", "contract", `Approved contract update ${existing.contract_id} v${updated.version}`, params.decision_notes ?? req.reason);
      this.emit(sw, "contract_changed", { contract_id: existing.contract_id, version: updated.version, notified_teams: notified });
      this.checkpoint(sw);
      return { request: req, contract: updated, notified_teams: notified };
    }

    this.logDecision(sw, "orchestrator", "contract", `Rejected contract update ${req.contract_id}`, params.decision_notes ?? "Rejected");
    this.checkpoint(sw);
    return { request: req, contract: existing, notified_teams: req.notified_teams };
  }

  mergeSwarm(params: {
    swarm_id: string;
    summary?: string;
    gate_results?: Array<{ gate_id: string; passed: boolean; notes?: string }>;
    handoff_notes?: Record<string, string>;
  }): FinalDeliverable {
    const sw = this.getSwarm(params.swarm_id);
    const plan = sw.blackboard.plan;
    if (!plan) throw new Error("Cannot merge swarm without a plan.");

    sw.phase = "INTEGRATE";
    const order = plan.integration_order.length > 0 ? plan.integration_order : Object.keys(sw.teams);
    const teamDeliverables: TeamDeliverable[] = [];
    const knownIssues: string[] = sw.blackboard.issues
      .filter((i) => i.status === "open")
      .map((i) => `[${i.severity}] ${i.source}: ${i.summary}`);

    for (const teamId of order) {
      const team = sw.teams[teamId];
      if (!team) continue;
      const tasks = team.tasks.map((id) => sw.tasks[id]).filter(Boolean);
      const accepted = tasks.filter((t) => t.status === "accepted" || t.status === "awaiting_review");
      const notAccepted = tasks.filter((t) => t.status !== "accepted" && t.status !== "awaiting_review");

      const compliance: TeamDeliverable["contract_compliance"] = {};
      for (const c of Object.values(sw.blackboard.contracts)) {
        if (c.from_team === teamId) {
          compliance[c.contract_id] = {
            compliant: notAccepted.length === 0 && accepted.length > 0,
            notes: accepted.length > 0 ? `${accepted.length} artifact(s) submitted` : "No artifacts submitted yet",
          };
        }
      }

      const td: TeamDeliverable = {
        team_id: teamId,
        summary: `${team.name}: ${accepted.length}/${tasks.length} task(s) accepted/ready.`,
        artifacts: accepted.map((t) => ({
          task_id: t.task_id,
          role_id: t.specialist_role,
          objective: t.spec.objective,
          deliverable: t.envelope?.deliverable ?? t.raw_text ?? null,
          produced_by: t.produced_by,
        })),
        contract_compliance: compliance,
        known_issues: notAccepted.map((t) => `Task ${t.task_id} (${t.specialist_role}) status=${t.status}`),
        handoff_notes: params.handoff_notes?.[teamId] ?? `Merged in integration order.`,
        submitted_at: nowIso(),
      };

      team.deliverable = td;
      team.status = notAccepted.length === 0 && accepted.length > 0 ? "completed" : team.status;
      teamDeliverables.push(td);
    }

    const modelsUsed: FinalDeliverable["models_used"] = {};
    for (const log of sw.call_logs) {
      if (!modelsUsed[log.alias]) {
        modelsUsed[log.alias] = { provider: log.provider, model_used: log.model_used, calls: 0 };
      }
      modelsUsed[log.alias].calls += 1;
    }

    const gates =
      params.gate_results ??
      plan.gates.map((g) => ({
        gate_id: g.gate_id,
        passed: knownIssues.filter((i) => i.startsWith("[blocker]") || i.startsWith("[error]")).length === 0,
        notes: g.requires_human ? "Marked requires_human: confirm with user before release." : "Auto-evaluated against open issues.",
      }));

    sw.phase = "FINAL_GATE";
    for (const g of gates) {
      if (g.passed) this.emit(sw, "gate_passed", { gate_id: g.gate_id });
    }

    const final: FinalDeliverable = {
      swarm_id: sw.swarm_id,
      request: sw.request,
      domain: plan.domain,
      complexity: plan.complexity,
      status: "delivered",
      summary: params.summary ?? `Integrated ${teamDeliverables.length} team deliverable(s) for "${sw.request}".`,
      integration_order: order,
      team_deliverables: teamDeliverables,
      gate_results: gates,
      known_issues: knownIssues,
      usage: this.getBudget(sw.swarm_id),
      models_used: modelsUsed,
      created_at: nowIso(),
    };

    sw.final = final;
    sw.phase = "DELIVER";
    sw.updated_at = nowIso();
    this.emit(sw, "swarm_delivered", { teams: teamDeliverables.length, issues: knownIssues.length });
    this.checkpoint(sw);
    return final;
  }

  terminateSwarm(swarmId: string, reason = "Terminated by caller"): FinalDeliverable {
    const sw = this.getSwarm(swarmId);
    const partial = sw.blackboard.plan
      ? this.mergeSwarm({ swarm_id: swarmId, summary: `Partial results on termination: ${reason}` })
      : {
          swarm_id: sw.swarm_id,
          request: sw.request,
          domain: sw.classification.domain,
          complexity: sw.classification.complexity,
          status: "partial_terminated" as const,
          summary: `Terminated before planning: ${reason}`,
          integration_order: [],
          team_deliverables: [],
          gate_results: [],
          known_issues: [],
          usage: this.getBudget(swarmId),
          models_used: {},
          created_at: nowIso(),
        };
    partial.status = "partial_terminated";
    sw.final = partial;
    sw.phase = "TERMINATED";
    sw.updated_at = nowIso();
    this.emit(sw, "swarm_terminated", { reason });
    this.checkpoint(sw);
    return partial;
  }

  getStatus(swarmId: string): Record<string, unknown> {
    const sw = this.getSwarm(swarmId);
    const tasks = Object.values(sw.tasks);
    const byStatus: Record<string, number> = {};
    for (const t of tasks) byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;

    return {
      swarm_id: sw.swarm_id,
      phase: sw.phase,
      domain: sw.classification.domain,
      complexity: sw.blackboard.plan?.complexity ?? sw.classification.complexity,
      model_selection: sw.config.model_selection,
      teams: Object.values(sw.teams).map((t) => ({
        team_id: t.team_id,
        name: t.name,
        status: t.status,
        lead_alias: t.lead?.resolved_alias ?? null,
        specialist_count: t.specialists.length,
        task_count: t.tasks.length,
      })),
      tasks_summary: { total: tasks.length, by_status: byStatus },
      open_issues: sw.blackboard.issues.filter((i) => i.status === "open"),
      budget: this.getBudget(swarmId),
      fallbacks_taken: sw.events.filter((e) => e.type === "fallback_taken").map((e) => e.payload),
      contracts_count: Object.keys(sw.blackboard.contracts).length,
      messages_count: sw.blackboard.messages.length,
      updated_at: sw.updated_at,
    };
  }

  private safeResolvePreview(config: SwarmConfig, agent: { tier: Tier; team_id?: string; role_id?: string; model_hint?: string; assigned_model?: string }, taskOverride?: string): string {
    try {
      return this.router.resolve(config, agent, taskOverride).selected;
    } catch {
      if (taskOverride && config.models[taskOverride]) return taskOverride;
      if (agent.tier === "specialist" && agent.role_id && config.model_bindings.roles?.[agent.role_id]) {
        return config.model_bindings.roles[agent.role_id];
      }
      if (agent.team_id && config.model_bindings.teams?.[agent.team_id]) {
        const tb = config.model_bindings.teams[agent.team_id];
        if (agent.tier === "team_lead" && tb.team_lead) return tb.team_lead;
        if (agent.tier === "specialist" && tb.specialist) return tb.specialist;
      }
      if (config.model_selection === "assisted" && agent.assigned_model) return agent.assigned_model;
      if (agent.tier === "orchestrator") return config.model_bindings.tiers.orchestrator ?? "host";
      if (agent.tier === "team_lead") return config.model_bindings.tiers.team_lead ?? "host";
      return config.model_bindings.tiers.specialist;
    }
  }

  private identifyParticipant(sw: SwarmRecord, id: string): { tier: Tier | "user"; team_id?: string } {
    const found = this.tryIdentifyParticipant(sw, id);
    if (!found) throw new Error(`Unknown participant "${id}" in swarm "${sw.swarm_id}".`);
    return found;
  }

  private tryIdentifyParticipant(sw: SwarmRecord, id: string): { tier: Tier | "user"; team_id?: string } | undefined {
    if (id === "user") return { tier: "user" };
    if (id === "orchestrator" || id === sw.orchestrator?.agent_id) return { tier: "orchestrator" };
    for (const team of Object.values(sw.teams)) {
      if (team.lead?.agent_id === id || id === `${team.team_id}_lead`) {
        return { tier: "team_lead", team_id: team.team_id };
      }
      if (team.specialists.some((s) => s.agent_id === id)) {
        return { tier: "specialist", team_id: team.team_id };
      }
    }
    return undefined;
  }

  private logDecision(
    sw: SwarmRecord,
    author: string,
    category: SwarmRecord["blackboard"]["decisions"][number]["category"],
    summary: string,
    rationale: string
  ): void {
    sw.blackboard.decisions.push({
      decision_id: shortId("dec"),
      timestamp: nowIso(),
      author,
      category,
      summary,
      rationale,
    });
  }

  private addIssue(
    sw: SwarmRecord,
    severity: "info" | "warning" | "error" | "blocker",
    source: string,
    summary: string,
    details?: string
  ): void {
    sw.blackboard.issues.push({
      issue_id: shortId("iss"),
      timestamp: nowIso(),
      severity,
      source,
      summary,
      details,
      status: "open",
    });
  }

  private emit(sw: SwarmRecord, type: string, payload: Record<string, unknown>): void {
    sw.events.push({
      event_id: shortId("evt"),
      timestamp: nowIso(),
      swarm_id: sw.swarm_id,
      type,
      payload,
    });
  }

  private checkpoint(sw: SwarmRecord): void {
    if (!sw.checkpoint_path) return;
    try {
      const safePath = resolveSafeCheckpointPath(sw.checkpoint_path);
      const dir = path.dirname(safePath);
      fs.mkdirSync(dir, { recursive: true });
      const serialized = redactSecrets(JSON.stringify(sw, null, 2));
      fs.writeFileSync(safePath, serialized, { encoding: "utf-8", mode: 0o600 });
    } catch {
      // Checkpoint failure is non-fatal
    }
  }
}

export function resolveSafeCheckpointPath(requestedPath: string): string {
  const baseDir = path.resolve(
    process.env.BUILDING_BLOCKS_CHECKPOINT_DIR || path.join(process.cwd(), ".building-blocks-checkpoints")
  );
  const candidate = path.isAbsolute(requestedPath)
    ? path.resolve(requestedPath)
    : path.resolve(baseDir, requestedPath);
  const rel = path.relative(baseDir, candidate);
  if (rel.startsWith("..") || path.isAbsolute(rel) || rel === "") {
    throw new Error(
      `checkpoint_path must stay inside "${baseDir}". Set BUILDING_BLOCKS_CHECKPOINT_DIR to allow another directory.`
    );
  }
  if (!candidate.toLowerCase().endsWith(".json")) {
    throw new Error("checkpoint_path must end with .json.");
  }
  return candidate;
}

function findTeamTemplate(profile: RoleProfile | undefined, teamId: string) {
  if (!profile) return undefined;
  return (
    profile.team_templates.find((t) => t.team_id === teamId) ??
    profile.cross_cutting_teams.find((t) => t.team_id === teamId)
  );
}
