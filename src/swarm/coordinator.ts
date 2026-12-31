import { toolTarget, type Activities, type Activity } from "./activity.js";
import { connectOrder, adjustPlan, gateScope, orderProblems, type TeamChoice } from "../profiles/adjust.js";
import { announce, instructions, lateChanges, publish, receive, updateTool, validateUpdates } from "./communication.js";
import { canReview, reviewAliases, reviewPolicy, recordAuthor, reviewEvidence, verifyAcceptedReview } from "./review.js";
import type { ProducedBy, ToolLimit } from "../types.js";
import { approvers, bindApprovers, requestApproval, secured, verified, canonical } from "./approvals.js";
import { startBranch, publishBranch, withoutBody, type Draft } from "./pull-request.js";
import { deliveryState } from "./partial.js";
import { ForbiddenDecision, InvalidDecision } from "../decision-errors.js";
import { planIssues, planSchema } from "./plan-schema.js";
import crypto from "node:crypto";
import { indexGateResults, scoreRubric, trustProblems } from "./gates.js";
import fs from "node:fs";
import path from "node:path";
import type {
  AcceptanceGate,
  AgentInstance,
  ArtifactRecord,
  BudgetSnapshot,
  Complexity,
  ContractChangeRequest,
  ExternalMessagePolicy,
  FinalDeliverable,
  GateCheck,
  GateResult,
  InterfaceContract,
  ModelEntry,
  PlannedTeam,
  RoleProfile,
  SenderProvenance,
  SpecialistEnvelope,
  SwarmConfig,
  ExecutionInput,
  SwarmExecution,
  SwarmLimits,
  SwarmMessage,
  SwarmPlan,
  SwarmRecord,
  TaskRecord,
  TaskSpec,
  TaskStatus,
  TeamDeliverable,
  TeamState,
  Tier,
  ToolCall,
} from "../types.js";
import type { AdapterRegistry, InheritAdapter } from "../adapters/index.js";
import { ProfileRegistry } from "../profiles/registry.js";
import {
  envelopeSchema,
  SPECIALIST_ENVELOPE_SCHEMA,
  assembleOrchestratorPrompt,
  assembleSpecialistPrompt,
  assembleTeamLeadPrompt,
  buildModelCatalogText,
  buildUnknownDomainMetaPrompt,
  type MailboxMessageView,
  type UpstreamArtifactView,
  untrustedData,
} from "../prompts/assembler.js";
import { MAX_REFERENCE_CHARS, MAX_REFERENCE_ITEMS, references, unknownReference } from "./reference.js";
import { buildDataDisclosure, redactSecrets, trackSecretEnvVar, validateApiKeyEnvName, validateBaseUrl, validateSafeIdentifier } from "../security.js";
import { BudgetTracker, CallPipeline, type PipelineCallbacks, checkEmbeddedSchemas, checkSchemaPatterns, budgetTrackerOptionsFromConfig } from "../routing/pipeline.js";
import { DEFAULT_LIMITS, findCheapestByTag, limitErrors, MODEL_CEILINGS, ModelRouter, HOST_RESERVED, normalizeSwarmConfig, routeOf } from "../routing/router.js";
import { TaskCopy, discard } from "../tools/task-workspace.js";
import { showChanges, type FileChange } from "../tools/diff.js";
import { ExecutionRuntime, publicError, type ExecutionConfig } from "../tools/workspace.js";
import { artifactRef, callTool, grantedTools, profileToolLimits, toolLimit, toolsForTask, validateGrants, type TaskTools } from "../tools/specialist-tools.js";
import { checkProblem, describeEvidence, freshEvidence, runChecks } from "./gate-checks.js";
import { isDeepStrictEqual } from "node:util";
import { getAutonomyState } from "./autonomy-runtime.js";
import { changeReviewOf, reviewProblem } from "./host-review.js";
import { distinct } from "./defects.js";
import { fileOwners, report as reviewReport, REVIEW_ISSUE, reviewBasis } from "./change-review.js";
import { readCheckpoint, saveCheckpoint } from "./checkpoint-journal.js";
import { abandonCheckpointLock, acquireCheckpointLock, heldCheckpointLock, cleanupOrphanCheckpointTemps, readCheckpointLock, releaseCheckpointLock } from "./checkpoint-store.js";

function nowIso(): string {
  return new Date().toISOString();
}

function shortId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
}

/** Bumped when the persisted SwarmRecord shape changes incompatibly. */
export const CHECKPOINT_SCHEMA_VERSION = 2;

/**
 * Strict task lifecycle. Only the edges listed here are legal; any other
 * transition is a programming error and throws. Terminal states have no edges.
 */
const TASK_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  pending_deps: ["queued", "blocked", "failed"],
  queued: ["running", "frozen_budget", "failed", "pending_deps"],
  running: ["awaiting_review", "blocked", "failed"],
  awaiting_review: ["accepted", "revision_requested", "rejected"],
  revision_requested: ["queued", "running", "rejected", "failed"],
  accepted: [],
  rejected: [],
  blocked: ["queued", "failed"],
  failed: ["queued"],
  frozen_budget: ["queued"],
};

/**
 * Hard bound on provider executions per task across explicit interrupted-task
 * retries (the interrupted attempt counts). Beyond this, recovery refuses to
 * replay the task and reports it for manual resolution.
 */
export const MAX_INTERRUPTED_TASK_ATTEMPTS = 3;

/**
 * A failed task whose execution was interrupted by a restart. The durable
 * `interrupted_at` marker is authoritative; the message match also recognizes
 * checkpoints written before the marker existed.
 */
export function isInterruptedTask(task: TaskRecord): boolean {
  return (
    task.status === "failed" &&
    (task.interrupted_at != null || /interrupted by restart/i.test(task.error?.message ?? ""))
  );
}

/** Operator choices for swarms that don't set their own. */
export interface SwarmDefaults {
  model_bindings?: SwarmConfig["model_bindings"];
  budgets?: Partial<NonNullable<SwarmConfig["budgets"]>>;
  limits?: Partial<NonNullable<SwarmConfig["limits"]>>;
}

const FILES_HEADING = "\n\n# FILES\n";
/** What a task's named files may add to its first prompt. The rest it reads itself. */
const MAX_STARTING_FILES = 40;
const MAX_STARTING_CHARS = 24_000;

/** One task in the whole swarm has nobody to tell about its work. */
function worksAlone(sw: SwarmRecord): boolean {
  const plans = getAutonomyState(sw)?.lead_plans;
  return !!plans && Object.keys(sw.teams).length === 1 && Object.keys(sw.tasks).length === 1 && Object.values(plans).flat().length === 1;
}

const pickReview = ({ complete, omitted, blocking_count, minor_count }: ReturnType<typeof reviewReport>) => ({ complete, omitted, blocking_count, minor_count });
/** Files that specialists wrote, or deliverables that hold source text. */
const wroteCode = (sw: SwarmRecord) => fileOwners(sw).size > 0 ||
  Object.values(sw.tasks).some(t => typeof (t.envelope?.deliverable as { source?: unknown } | null | undefined)?.source === "string");

export class SwarmCoordinator {
  private readonly approvalKeys = approvers();
  /** Set by an autonomous run, which can pay for an answer. Host-driven runs have none. */
  readonly questionHandlers = new WeakMap<SwarmRecord, (asker: TaskRecord) => void>();
  private readonly mailIndex = new WeakMap<SwarmRecord, { cursor: number; inboxes: Map<string, SwarmMessage[]> }>();
  public readonly profiles: ProfileRegistry;
  public readonly adapters: AdapterRegistry;
  public readonly router: ModelRouter;
  public readonly pipeline: CallPipeline;

  private readonly execution?: ExecutionRuntime;
  /** Stops tools that are still running when a swarm closes. */
  private readonly toolStops = new Map<string, AbortController>();
  /**
   * Swarms whose execution grant came from a caller of this process. A grant
   * read from a checkpoint file isn't trusted, since anyone who can edit the
   * file could widen it.
   */
  private readonly executionGrants = new Set<string>();
  /** Files each task wrote in a shared workspace. Lost on a restart, so a resumed task shows only its later changes. */
  private readonly written = new WeakMap<TaskRecord, Map<string, FileChange>>();
  private readonly merges = new Map<string, Promise<unknown>>();
  private readonly finished = new Set<string>();
  /** Called with a swarm's ID after every change, including its creation or resume. */
  onChange?: (swarmId: string) => void;
  private readonly activity = new WeakMap<SwarmRecord, Map<string, Activity>>();
  private swarms = new Map<string, SwarmRecord>();
  /** Includes queued continuations that haven't emitted autonomy_started yet. */
  private readonly autonomousOwners = new Set<string>();
  /**
   * Autonomous loops executing right now, by swarm. The saved status can't tell:
   * a checkpoint from a crashed run says "running", and a continuation starts
   * out as "awaiting_human".
   */
  private readonly activeRuns = new Map<string, number>();
  private budgets = new Map<string, BudgetTracker>();
  /** One drain promise and one coalesced wakeup per active swarm. */
  private pumps = new Map<string, { done: Promise<void>; wake: () => void }>();
  /** swarm_id -> task_id -> completion deferred, resolved when the task settles. */
  private completions = new Map<string, Map<string, { promise: Promise<void>; resolve: () => void }>>();
  /** checkpoint safePath -> ownership token from this coordinator's latest acquire. */
  private checkpointTokens = new Map<string, string>();
  private globalModels: Record<string, ModelEntry> = {
    host: { provider: "inherit", alias: "host", cost_tier: 3, tags: ["general", "reasoning", "host"] },
  };
  private globalBindings: SwarmConfig["model_bindings"] = {
    tiers: { orchestrator: "host", team_lead: "host", specialist: "" },
    teams: {},
    roles: {},
  };

  private readonly defaults: SwarmDefaults;
  /** Whether the connected app runs model calls for this server. Many don't. */
  readonly hostCanRun: () => boolean;

  constructor(opts: {
    adapters: AdapterRegistry;
    inheritAdapter?: InheritAdapter;
    profiles?: ProfileRegistry;
    initialModels?: Record<string, ModelEntry>;
    /** Operator settings for workspaces and commands. Execution is off without them. */
    execution?: ExecutionConfig;
    defaults?: SwarmDefaults;
  }) {
    this.defaults = opts.defaults ?? {};
    this.hostCanRun = () => opts.inheritAdapter?.supportsSampling() ?? false;
    if (opts.execution) this.execution = new ExecutionRuntime(opts.execution);
    this.adapters = opts.adapters;
    this.profiles = opts.profiles ?? new ProfileRegistry();
    this.router = new ModelRouter(opts.adapters, opts.inheritAdapter);
    this.pipeline = new CallPipeline(opts.adapters, this.router);
    if (opts.initialModels) {
      for (const [alias, entry] of Object.entries(opts.initialModels)) {
        if (alias === "host" && entry.provider !== "inherit") throw new Error(HOST_RESERVED);
        trackSecretEnvVar(entry.api_key_env);
        this.globalModels[alias] = { ...entry, alias };
      }
    }
  }

  getSwarm(swarmId: string): SwarmRecord {
    const sw = this.swarms.get(swarmId);
    if (!sw) throw new Error(`Unknown swarm_id "${swarmId}". Finished swarms may expire. Use swarm_resume with the checkpoint path if saved.`);
    return sw;
  }

  // Track completion order, including resumed finals. A failed checkpoint
  // write never makes a record eligible. Never create files for opt-out runs.
  private rememberFinal(sw: SwarmRecord): void {
    if (!sw.final) return;
    this.finished.add(sw.swarm_id);
    this.trimFinished();
  }

  private trimFinished(): void {
    if (this.finished.size <= 128) return;
    // Pinned finals do not consume slots until their work settles.
    const eligible: string[] = [];
    for (const id of this.finished) {
      const sw = this.swarms.get(id);
      if (!sw?.final || this.activeRuns.has(id) || this.autonomousOwners.has(id) ||
          this.pumps.has(id) || this.merges.has(id) ||
          Object.values(sw.tasks).some(t => t.status === "queued" || t.status === "running")) continue;
      eligible.push(id);
    }
    for (const id of eligible.slice(0, -128)) {
      const file = this.swarms.get(id)?.checkpoint_path;
      if (file) {
        const token = this.checkpointTokens.get(file);
        if (token) releaseCheckpointLock(file, token);
        this.checkpointTokens.delete(file);
      }
      this.finished.delete(id);
      this.swarms.delete(id);
      this.budgets.delete(id);
      this.completions.delete(id);
      this.toolStops.delete(id);
      this.executionGrants.delete(id);
    }
  }

  listSwarms(): string[] {
    this.trimFinished();
    return Array.from(this.swarms.keys());
  }

  private assertOpen(sw: SwarmRecord): void {
    if (sw.final || sw.phase === "DELIVER" || sw.phase === "TERMINATED") {
      throw new Error("Swarm is already final. Its work and gate decisions cannot be changed.");
    }
  }

  /** MCP lifecycle commands must not race a job or bypass a paused autonomous run. */
  assertManualMutation(swarmId: string): void {
    const sw = this.getSwarm(swarmId);
    this.assertOpen(sw);
    if (this.isAutonomousSwarm(sw)) {
      throw new Error("Manual lifecycle changes are unavailable for an autonomous swarm. Use swarm_run_autonomous to continue.");
    }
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
  ): Promise<{ ok: boolean; alias: string; entry: ModelEntry; validation_warning?: string; data_disclosure?: Record<string, string[]> }> {
    if (opts?.swarm_id) this.assertManualMutation(opts.swarm_id);
    const problems = limitErrors(entry.limits, MODEL_CEILINGS);
    if (problems.length) throw new Error(problems.join(" "));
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
    const denied = this.adapters.destinationError(entry);
    if (denied) throw new Error(denied);
    if (alias === "host" && entry.provider !== "inherit") throw new Error(HOST_RESERVED);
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

    // Validation may have yielded while the swarm changed owner.
    if (opts?.swarm_id) this.assertManualMutation(opts.swarm_id);
    this.globalModels[alias] = full;
    if (opts?.swarm_id) {
      const sw = this.getSwarm(opts.swarm_id);
      sw.config.models[alias] = full;
      if (full.in_pool && sw.config.model_pool && !sw.config.model_pool.includes(alias)) {
        sw.config.model_pool.push(alias);
      }
      sw.updated_at = nowIso();
      return { ok: true, alias, entry: full, validation_warning: warning, data_disclosure: this.refreshDisclosure(sw) };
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
            ? ["openai_compatible", "claude_code"].includes(entry.provider)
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
  }): { ok: boolean; bindings: SwarmConfig["model_bindings"]; data_disclosure?: Record<string, string[]> } {
    const sw = params.swarm_id ? this.getSwarm(params.swarm_id) : null;
    if (sw) this.assertManualMutation(sw.swarm_id);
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
      return { ok: true, bindings: structuredClone(bindings), data_disclosure: this.refreshDisclosure(sw) };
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
      family?: string;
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
    review_policy?: SwarmConfig["review_policy"];
    minimum_gate_trust?: SwarmConfig["minimum_gate_trust"];
    partial_delivery?: boolean;
    checkpoint_path?: string;
    message_policy?: ExternalMessagePolicy;
    execution?: ExecutionInput;
    /** The server itself makes the planner's and the leads' calls. */
    autonomous?: boolean;
  }): Promise<{
    swarm_id: string;
    phase: string;
    classification: SwarmRecord["classification"];
    orchestrator_prompt: string;
    meta_prompt?: string;
    suggested_plan?: SwarmPlan;
    /** Said only when a swarm is probably not worth its tokens. */
    advice?: string;
    data_disclosure: Record<string, string[]>;
    warnings: string[];
    limits: SwarmLimits;
  }> {
    if (input.minimum_gate_trust !== undefined && !["executable", "executable_or_human"].includes(input.minimum_gate_trust)) {
      throw new Error("Invalid minimum_gate_trust.");
    }
    let modelHints: boolean | undefined;
    if (!input.specialist_model && !input.model_bindings) {
      // Nobody chose models here, so nothing may leave the connected app's own one.
      if (!this.defaults.model_bindings) modelHints = false;
      const bindings = this.defaults.model_bindings ?? (this.hostCanRun() ? { tiers: { orchestrator: "host", team_lead: "host", specialist: "host" } } : undefined);
      if (!bindings) {
        throw new Error("Which model should do the work? A swarm requires either `specialist_model` (shorthand) or both `models` and `model_bindings`. " +
          (this.adapters.has("claude_code") ? 'To use the Claude Code installed on this computer, with its own sign-in and no API key, pass specialist_model {"provider":"claude_code","model":"sonnet"}. ' : "") +
          "To set this once for every swarm, the operator can add `defaults.model_bindings` to the server config file.");
      }
      input = { ...input, model_bindings: structuredClone(bindings) };
    }
    const hostTiers = input.specialist_model && !input.model_bindings ? [] : Object.entries(input.model_bindings?.tiers ?? {}).flatMap(([tier, alias]) => alias ? [tier] : []);
    const ownBudget = input.budgets?.token_budget_total ?? input.constraints?.token_budget_total ?? input.limits?.token_budget_total;
    const budgets = mergeSettings(this.defaults.budgets, input.budgets) as NonNullable<SwarmConfig["budgets"]>;
    // A caller can set the token budget in three places, and any of them beats the operator's default.
    if (ownBudget !== undefined && budgets.token_budget_total !== undefined) budgets.token_budget_total = ownBudget;
    // The worst case belongs to conservative mode and is invalid without it.
    if (input.budgets?.conservative === false && input.budgets.worst_case_output_tokens === undefined) delete budgets.worst_case_output_tokens;
    input = { ...input, budgets: Object.keys(budgets).length ? budgets : undefined, limits: mergeSettings(this.defaults.limits, input.limits) as SwarmConfig["limits"] };
    const mergedModels = { ...this.globalModels, ...(input.models ?? {}) };
    const config = normalizeSwarmConfig({
      review_policy: input.review_policy,
      minimum_gate_trust: input.minimum_gate_trust,
      partial_delivery: input.partial_delivery,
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
      model_hints: modelHints,
      skip_validation_pings: input.skip_validation_pings ?? false,
    });
    // Tiers nobody bound use the connected app's model. An autonomous run needs one the server can call,
    // so there they share the specialists' model. Explicit bindings and fallbacks for "host" stay as they are.
    if (input.autonomous && !this.hostCanRun() && !config.host_model_fallback && !config.fallbacks?.host?.length) {
      for (const tier of ["orchestrator", "team_lead"] as const) {
        if (!hostTiers.includes(tier)) config.model_bindings.tiers[tier] = config.model_bindings.tiers.specialist;
      }
    }

    const limits: SwarmLimits = { ...DEFAULT_LIMITS, ...(config.limits ?? {}) };
    if (limits.require_gate_evidence !== undefined && typeof limits.require_gate_evidence !== "boolean") {
      throw new Error("require_gate_evidence must be a boolean");
    }

    // Reject invalid conservative-budget config before the validation checklist
    // (which may issue adapter validation pings) or any provider call. The
    // options live in config.budgets, so checkpoints persist them and resume
    // reconstructs the same tracker mode.
    const trackerOptions = budgetTrackerOptionsFromConfig(config.budgets);

    // Run 7-point validation checklist and report ALL failures together
    const { errors, warnings } = await this.router.validateConfig(config);
    if (config.review_policy !== undefined && !["different_agent", "different_family"].includes(config.review_policy)) {
      errors.push("Invalid review_policy.");
    }
    if (config.review_policy === "different_family" && !canReview(config, this.router)) {
      errors.push("No eligible independent reviewer. Configure two known model families and permit a different_family reviewer.");
    }
    if (errors.length > 0) {
      throw new Error(`swarm_init validation failed (${errors.length} issue(s)):\n- ${errors.join("\n- ")}`);
    }

    const swarmId = shortId("sw");
    const classification = this.profiles.classify(input.request, input.profile_hint, input.complexity ?? "auto", Boolean(input.execution));
    const profile = classification.requires_meta_prompt ? undefined : this.profiles.get(classification.profile_id);

    const execution = input.execution ? this.prepareExecution(input.execution, profile?.acceptance_gates ?? []) : undefined;
    const gitOutput = execution?.pull_request
      ? await startBranch(this.execution!, execution.workspace, execution.pull_request.branch ?? "swarm/" + swarmId) : undefined;
    // Another swarm may have claimed the workspace while Git ran.
    if (gitOutput) this.assertWorkspaceFree(execution!.workspace);
    if (execution) {
      warnings.push(
        `Specialists can use files in workspace "${execution.workspace}". Contents they read are sent to the providers listed in data_disclosure.`
      );
    }
    if ((input.reference_material?.length ?? 0) > MAX_REFERENCE_ITEMS) throw new Error(`reference_material allows up to ${MAX_REFERENCE_ITEMS} items.`);
    const referenceChars = input.reference_material?.reduce((sum, text) => sum + text.length, 0) ?? 0;
    if (referenceChars > MAX_REFERENCE_CHARS) {
      warnings.push(`reference_material has ${referenceChars} characters, and one prompt shows up to ${MAX_REFERENCE_CHARS}. Long items are cut there. Split them so each task can name the parts it needs.`);
    }
    const requiredGates = [...(profile?.acceptance_gates ?? []), ...(execution?.required_gates ?? [])];

    const pool = this.router.getApprovedPool(config);
    const orchPrompt = assembleOrchestratorPrompt({
      tokenBudget: config.budgets?.token_budget_total,
      profile,
      domain: classification.domain,
      userRequest: input.request,
      limits,
      specialistModelAlias: config.model_bindings.tiers.specialist,
      assistedMode: config.model_selection === "assisted",
      modelCatalog: config.model_selection === "assisted" ? buildModelCatalogText(config.models, pool) : undefined,
      costCeiling: config.budgets?.cost_ceiling,
    });

    const disclosure = this.disclosure(config, [profile]);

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
    const checkpoint = input.checkpoint_path || (execution?.isolation === "task" ? defaultCheckpoint().path : undefined);
    if (execution?.isolation === "task" && !checkpoint) throw Error("Task isolation requires a writable checkpoint directory.");
    if (checkpoint) {
      safeCheckpointPath = resolveSafeCheckpointPath(checkpoint);
      if (execution?.isolation === "task") warnings.push("Task workspace recovery checkpoint: " + checkpointName(safeCheckpointPath));
      fs.mkdirSync(path.dirname(safeCheckpointPath), { recursive: true });
      // The same single-owner lock resumeSwarm uses: an active initializer
      // excludes competing resumers (and vice versa) before the first write.
      const token = acquireCheckpointLock(safeCheckpointPath);
      // No destructive overwrite: an existing checkpoint belongs to a prior
      // run (valid or not); recover it with resumeSwarm or pick a new path.
      if (fs.existsSync(safeCheckpointPath)) {
        releaseCheckpointLock(safeCheckpointPath, token);
        throw new Error(
          `Checkpoint "${checkpointName(safeCheckpointPath)}" already exists; initSwarm will not overwrite a prior run. ` +
            `Use resumeSwarm to recover it or choose a different checkpoint_path.`
        );
      }
      cleanupOrphanCheckpointTemps(safeCheckpointPath);
      this.checkpointTokens.set(safeCheckpointPath, token);
    }

    const record: SwarmRecord = {
      swarm_id: swarmId,
      request: input.request,
      phase: "CLASSIFY",
      config,
      limits,
      classification: structuredClone(classification),
      plan_requirements: structuredClone({
        floor: profile?.min_staffing?.[classification.complexity],
        gates: requiredGates,
        tool_limits: profile && (profileToolLimits(profile) ?? []),
      }),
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
      artifacts: {},
      schema_version: CHECKPOINT_SCHEMA_VERSION,
      message_policy: input.message_policy,
      ...(gitOutput && { git_output: gitOutput }),
      ...(execution ? { execution, workspace_revision: 0, tool_log: [], gate_evidence: {} } : {}),
    };

    bindApprovers(record, this.approvalKeys);
    this.swarms.set(swarmId, record);
    if (execution) this.executionGrants.add(swarmId);
    this.budgets.set(swarmId, new BudgetTracker(trackerOptions));

    this.logDecision(record, "orchestrator", "classification", `Classified as ${classification.profile_id} (${classification.complexity})`, classification.rationale);
    this.emit(record, "swarm_initialized", { classification, data_disclosure: disclosure });

    const suggestedPlan = this.suggestedPlan(record);
    const metaPrompt = profile ? undefined : buildUnknownDomainMetaPrompt(input.request);

    this.checkpoint(record);

    return {
      swarm_id: swarmId,
      phase: record.phase,
      classification,
      orchestrator_prompt: orchPrompt,
      meta_prompt: metaPrompt,
      suggested_plan: suggestedPlan,
      ...(classification.profile_id === "code_change" && classification.complexity === "S" ? {
        advice: "This looks like one small change. A single agent usually makes it for fewer tokens than a swarm. A swarm still helps if you want a separate reviewer or a cheaper model to do the work.",
      } : {}),
      data_disclosure: disclosure,
      warnings,
      limits,
    };
  }

  /** The plan the profile suggests for this swarm. The same swarm always gets the same one. */
  suggestedPlan(sw: SwarmRecord): SwarmPlan | undefined {
    const { profile_id, complexity, requires_meta_prompt } = sw.classification;
    const profile = requires_meta_prompt ? undefined : this.profiles.get(profile_id);
    if (!profile) return undefined;
    const plan = this.profiles.buildSuggestedPlan(sw.swarm_id, profile, sw.request, complexity,
      sw.limits.max_teams, sw.limits.max_specialists_per_team, sw.constraints?.must_include_teams, sw.constraints?.must_exclude_teams);
    // The gates fixed at initialization count, even if the profile has changed since.
    plan.gates = structuredClone(sw.plan_requirements?.gates ?? [...plan.gates, ...(sw.execution?.required_gates ?? [])]);
    return plan;
  }

  /** The suggested plan, limited to the listed teams when there are any. */
  planFromSuggestion(swarmId: string, teams?: TeamChoice[]): SwarmPlan {
    const plan = this.suggestedPlan(this.getSwarm(swarmId));
    if (!plan) throw new Error("This swarm has no suggested plan. Send a complete plan.");
    return teams ? adjustPlan(plan, teams) : plan;
  }

  reviewWorkspace(sw: SwarmRecord) {
    this.assertExecutionAuthorized(sw);
    return sw.execution ? this.executionFor(sw)?.workspace(sw.execution.workspace) : undefined;
  }

  private executionFor(sw: SwarmRecord): ExecutionRuntime | undefined {
    return this.executionGrants.has(sw.swarm_id) && this.swarms.get(sw.swarm_id) === sw ? this.execution : undefined;
  }

  /** Why a resumed swarm can't use its workspace yet, or undefined when it can. */
  executionLocked(sw: SwarmRecord): string | undefined {
    if (!sw.execution || sw.final || this.executionGrants.has(sw.swarm_id)) return undefined;
    return `This swarm uses workspace "${sw.execution.workspace}", and a checkpoint file can't authorize that. ` +
      "Call swarm_resume again with the same execution settings you started it with.";
  }

  /** Specialists without their tools would report on work they could not do. */
  assertExecutionAuthorized(sw: SwarmRecord): void {
    const locked = this.executionLocked(sw);
    if (locked) throw new Error(locked);
  }

  /** Every provider that can receive work, whichever route a call takes. */
  private disclosure(config: SwarmConfig, profiles: (RoleProfile | undefined)[], overrides: string[] = [], staff: AgentInstance[] = []): Record<string, string[]> {
    const roles: { role_id: string; model_hint?: string }[] = [...staff, ...profiles.flatMap((p) => [...(p?.team_templates ?? []), ...(p?.cross_cutting_teams ?? [])]).flatMap((t) => t.specialists)];
    const hints = config.model_selection === "static" && config.model_hints !== false ? roles.flatMap((s) => {
      if (!s.model_hint || config.model_bindings.roles?.[s.role_id]) return [];
      // A private task looks only at private models, which can lead to another provider.
      return [false, true].flatMap((only) => findCheapestByTag(config.models, s.model_hint!, only || config.privacy?.default_private) ?? [])
        .map((alias): [string, string] => [s.role_id, alias]);
    }) : [];
    return buildDataDisclosure(config.models, config.model_bindings, config.model_selection === "assisted" ? this.router.getApprovedPool(config) : undefined, {
      route: (alias) => routeOf(config, alias, this.hostCanRun()), hints, overrides,
      reviewers: config.review_policy === "different_family" ? reviewAliases(config, this.router) : [],
    });
  }

  /** Models, bindings, the plan's profile and single tasks can all send work somewhere new after the start. */
  private refreshDisclosure(sw: SwarmRecord): Record<string, string[]> {
    const ids = new Set([sw.classification.requires_meta_prompt ? undefined : sw.classification.profile_id, sw.blackboard.plan?.profile_id]);
    const overrides = new Set([...Object.values(sw.tasks).map((t) => t.spec.model), sw.change_review?.model].flatMap((alias) => alias ? [alias] : []));
    const next = this.disclosure(sw.config, [...ids].map((id) => id === undefined ? undefined : this.profiles.get(id)), [...overrides],
      // A custom profile may be gone after a restart, but its people keep their hints.
      Object.values(sw.teams).flatMap((t) => t.specialists));
    if (!isDeepStrictEqual(next, sw.data_disclosure)) {
      sw.data_disclosure = next;
      this.emit(sw, "disclosure_changed", { data_disclosure: next });
    }
    return next;
  }

  /** Rebuild every execution permission from the caller's settings and the live profile. */
  private reauthorizeExecution(sw: SwarmRecord, input: ExecutionInput): void {
    if (!sw.execution) throw new Error("This checkpoint has no execution settings, so none can be authorized.");
    if (sw.execution.workspace !== input.workspace) {
      throw new Error(`This swarm's work is in workspace "${sw.execution.workspace}", not "${input.workspace}".`);
    }
    const { profile_id, requires_meta_prompt } = sw.classification;
    const profile = requires_meta_prompt ? undefined : this.profiles.get(profile_id);
    if ((input.isolation ?? "shared") !== (sw.execution.isolation ?? "shared"))
      throw Error("Resume requires the original execution.isolation setting.");
    if (Boolean(input.pull_request) !== Boolean(sw.git_output) ||
        (input.pull_request && (input.pull_request.branch ?? "swarm/" + sw.swarm_id) !== sw.git_output?.branch))
      throw Error("Resume requires the original execution.pull_request setting.");
    sw.execution = this.prepareExecution(input, profile?.acceptance_gates ?? [], sw.swarm_id);
    const trusted = [...(profile?.acceptance_gates ?? []), ...(sw.execution.required_gates ?? [])];
    const ids = new Set(trusted.map((g) => g.gate_id));
    // Requirements found only in the checkpoint can add restrictions, never remove one.
    const stored = (sw.plan_requirements?.gates ?? []).filter((g) => !ids.has(g.gate_id));
    if (this.isAutonomousSwarm(sw)) {
      for (const gate of [...stored, ...(sw.blackboard.plan?.gates ?? [])]) {
        if (gate.check?.type === "command" && gate.check.report &&
            !trusted.some(g => g.gate_id === gate.gate_id && isDeepStrictEqual(g.check, gate.check))) {
          throw new Error(`Resume requires approval of the suite check for "${gate.gate_id}".`);
        }
      }
    }
    sw.plan_requirements = { ...sw.plan_requirements, gates: structuredClone([...trusted, ...stored]) };
    if (sw.blackboard.plan) {
      const errors = missingRequiredGates(sw.blackboard.plan, trusted, this.isAutonomousSwarm(sw), secured(sw));
      if (errors.length) throw new Error(`The checkpoint's plan doesn't match the authorized settings: ${errors.join(" ")}`);
    }
    const limits = this.toolLimits(sw);
    // Older checkpoints don't hold the limits of a custom profile that is missing now. Give no tool they didn't have.
    const named = sw.blackboard.plan?.profile_id;
    const unknown = (!requires_meta_prompt && !profile && !sw.plan_requirements.tool_limits) ||
      (named && (requires_meta_prompt || named !== profile_id) && !this.profiles.get(named) && !sw.plan_requirements.plan_tool_limits);
    for (const team of Object.values(sw.teams)) {
      const source = sw.blackboard.plan?.teams.find((t) => t.team_id === team.team_id)?.like ?? team.team_id;
      for (const agent of team.specialists) {
        agent.tool_allowlist = grantedTools(sw, agent.role_id, toolLimit(limits, source, agent.role_id))
          .filter((tool) => !unknown || agent.tool_allowlist.includes(tool));
      }
    }
  }

  /**
   * Every set of tool limits that applies: the ones recorded for the swarm's profile and for the one its plan
   * names, and those of the same profiles now. Naming another profile, or losing one, can't lift a limit.
   */
  private toolLimits(sw: SwarmRecord): (ToolLimit[] | undefined)[] {
    const { profile_id, requires_meta_prompt } = sw.classification;
    const profiles = new Set([requires_meta_prompt ? undefined : profile_id, sw.blackboard.plan?.profile_id]);
    return [sw.plan_requirements?.tool_limits, sw.plan_requirements?.plan_tool_limits, ...[...profiles].map((id) => profileToolLimits(id === undefined ? undefined : this.profiles.get(id)))];
  }

  private prepareExecution(input: ExecutionInput, profileGates: AcceptanceGate[], except?: string): SwarmExecution {
    if (!this.execution) {
      throw new Error("Execution is not enabled on this server. The operator must add an execution section to the server config file.");
    }
    this.execution.workspace(input.workspace);
    this.assertWorkspaceFree(input.workspace, except);
    const allow = validateGrants(input.allow, this.execution);
    const required = input.required_gates ?? [];
    indexGateResults([...profileGates, ...required]);
    const execution: SwarmExecution = { ...(input.pull_request && { pull_request: { ...input.pull_request } }), workspace: input.workspace, ...(input.isolation ? { isolation: input.isolation } : {}), allow, required_gates: structuredClone(required) };
    for (const gate of required) {
      if (!gate.check) throw new Error(`execution.required_gates "${gate.gate_id}" needs a check.`);
      const problem = checkProblem(gate.check, { execution } as SwarmRecord, this.execution);
      if (problem) throw new Error(`execution.required_gates "${gate.gate_id}": ${problem}.`);
    }
    return execution;
  }

  /** Two swarms in one directory would overwrite each other and share gate evidence. */
  private assertWorkspaceFree(workspace: string, except?: string): void {
    for (const sw of this.swarms.values()) {
      if (sw.swarm_id === except || sw.final || !sw.execution || !this.executionGrants.has(sw.swarm_id)) continue;
      let overlaps: boolean;
      try { overlaps = this.execution!.overlaps(workspace, sw.execution.workspace); }
      catch { continue; } // The other swarm's directory is gone.
      if (overlaps) {
        throw new Error(`Workspace "${workspace}" overlaps the one used by open swarm ${sw.swarm_id}. Finish or terminate that swarm first.`);
      }
    }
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
    this.assertManualMutation(plan.swarm_id);
    return this.installPlan(plan, opts, false);
  }

  /**
   * Dry run of swarm_plan: the same checks, nothing installed, every problem
   * reported together. Rule checks need a well-formed plan, so a structural
   * failure reports all structural problems and says the rest were skipped.
   */
  previewPlan(swarmId: string, plan: unknown, opts?: { strict_staffing?: boolean }) {
    const sw = this.getSwarm(swarmId);
    const limits = {
      max_teams: sw.limits.max_teams,
      max_specialists_per_team: sw.limits.max_specialists_per_team,
    };
    const errors = planIssues(plan);
    if (errors.length) {
      return { valid: false, stage: "structure" as const, errors, warnings: [], limits,
        next_step: "Fix these fields and validate again. Team, contract, gate and staffing rules were not checked." };
    }
    const checked = this.checkPlan(sw, plan as SwarmPlan, opts, this.isAutonomousSwarm(sw));
    const frozen = this.planFrozenReason(sw);
    if (frozen) checked.errors.push(frozen);
    else if (this.isAutonomousSwarm(sw)) checked.errors.push("swarm_run_autonomous manages this swarm, so swarm_plan can't change its plan.");
    const valid = checked.errors.length === 0;
    return {
      valid, stage: "rules" as const, errors: checked.errors, warnings: checked.warnings, limits,
      team_count: (plan as SwarmPlan).teams.length, total_specialists: checked.totalSpecialists,
      next_step: valid ? "Submit this plan with swarm_plan." : "Fix every listed error and validate again.",
    };
  }

  private validatePlan(sw: SwarmRecord, plan: SwarmPlan, opts: { strict_staffing?: boolean } | undefined, autonomous: boolean) {
    const shape = planIssues(plan);
    if (shape.length) throw new InvalidDecision(`Invalid SwarmPlan (${shape.length} issue(s)):\n- ${shape.join("\n- ")}`);
    const { errors, forbidden, ...checked } = this.checkPlan(sw, plan, opts, autonomous);
    if (errors.length > 0) {
      const message = `SwarmPlan validation failed (${errors.length} issue(s)):\n- ${errors.join("\n- ")}`;
      if (forbidden.length) throw new ForbiddenDecision(message);
      throw new InvalidDecision(message, "plan");
    }
    return checked;
  }

  private planFrozenReason(sw: SwarmRecord): string | undefined {
    if (sw.final || sw.phase === "DELIVER" || sw.phase === "TERMINATED") return "Swarm is already final. Initialize a new swarm.";
    if (Object.keys(sw.tasks).length ||
        Object.values(sw.teams).some((team) => team.lead || team.specialists.length || team.status !== "planned")) {
      return "The plan is frozen after spawning or starting work. Initialize a new swarm to change it.";
    }
    return undefined;
  }

  /** Rule checks for a structurally valid plan. Collects every problem and never mutates the swarm. */
  private checkPlan(sw: SwarmRecord, plan: SwarmPlan, opts: { strict_staffing?: boolean } | undefined, autonomous: boolean) {
    const errors: string[] = [];
    const warnings: string[] = [];
    const forbidden: string[] = [];
    if (plan.swarm_id !== sw.swarm_id) errors.push(`Plan belongs to a different swarm. Set swarm_id to "${sw.swarm_id}".`);
    try {
      checkEmbeddedSchemas(plan);
      indexGateResults(plan.gates);
    } catch (e) {
      (e instanceof InvalidDecision ? errors : forbidden).push((e as Error).message);
    }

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
        errors.push(`Team "${t.team_id}" has ${count} specialists, exceeding max_specialists_per_team (${sw.limits.max_specialists_per_team}). Split the team or raise limits.max_specialists_per_team at initialization.`);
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

    errors.push(...rosterErrors(plan), ...orderProblems(plan));
    if (!Array.isArray(plan.integration_order) || plan.integration_order.length !== teamIds.size ||
        new Set(plan.integration_order).size !== teamIds.size ||
        plan.integration_order.some((id) => !teamIds.has(id))) {
      const order = plan.integration_order;
      const detail = [
        ["missing", [...teamIds].filter((id) => !order.includes(id))],
        ["unknown", [...new Set(order.filter((id) => !teamIds.has(id)))]],
        ["repeated", [...new Set(order.filter((id, i) => order.indexOf(id) !== i))]],
      ].filter(([, ids]) => ids.length).map(([label, ids]) => `${label}: ${(ids as string[]).join(", ")}`);
      errors.push(`integration_order must contain every planned team exactly once and no unknown teams (${detail.join("; ")}).`);
    }

    // Check must_include / must_exclude constraints
    for (const reqTeam of sw.constraints?.must_include_teams ?? []) {
      if (!teamIds.has(reqTeam)) errors.push(`Required team "${reqTeam}" (must_include_teams) is missing from plan.`);
    }
    for (const excTeam of sw.constraints?.must_exclude_teams ?? []) {
      if (teamIds.has(excTeam)) errors.push(`Excluded team "${excTeam}" (must_exclude_teams) must not be in plan.`);
    }

    // Check contracts reference valid teams
    const contractIds = new Set<string>();
    for (const c of plan.contracts ?? []) {
      if (contractIds.has(c.contract_id)) errors.push(`Duplicate contract_id "${c.contract_id}".`);
      contractIds.add(c.contract_id);
      const cErr = validateSafeIdentifier(c.contract_id, "contract_id");
      if (cErr) errors.push(cErr);
      if (!teamIds.has(c.from_team)) errors.push(`Contract "${c.contract_id}" references unknown from_team "${c.from_team}".`);
      if (!teamIds.has(c.to_team)) errors.push(`Contract "${c.contract_id}" references unknown to_team "${c.to_team}".`);
    }

    // Validate assisted mode choices against pool & budget
    const assistedCheck = this.router.validateAssistedPlan(sw.config, plan);
    errors.push(...assistedCheck.errors);

    // Check staffing adequacy against profile minimum staffing floors.
    // Strict staffing enforces the PUBLISHED floor, never a clamp: a caller
    // cap below the floor makes the floor impossible and must be rejected,
    // not silently satisfied by lowering the bar to the cap. Non-strict
    // planning keeps the advisory clamped comparison (compatible manual
    // workflow) but surfaces an impossible floor as a warning.
    const { profile_id, complexity, requires_meta_prompt } = sw.classification;
    const profile = requires_meta_prompt ? undefined : this.profiles.get(profile_id);
    // Legacy records predate the snapshot. Never accept a proposed profile as
    // the source of its own requirements.
    const requirements = sw.plan_requirements ?? {
      floor: profile?.min_staffing?.[complexity], gates: profile?.acceptance_gates ?? [],
    };
    if ((autonomous || opts?.strict_staffing) && !sw.plan_requirements && !requires_meta_prompt && !profile) {
      forbidden.push(`Cannot verify requirements for missing profile "${profile_id}".`);
    }
    if (!requires_meta_prompt && plan.teams.some((t) => t.like)) {
      const suggested = new Set(this.suggestedPlan(sw)?.teams.map((t) => t.team_id));
      const known = (id: string) => suggested.has(id) || Boolean(findTeamTemplate(profile, id));
      for (const { team_id, like } of plan.teams) {
        if (!like || like === team_id) continue;
        if (!known(like)) errors.push(`Team "${team_id}" copies unknown team "${like}".`);
        // It would swap that team's people and tool limits for another's.
        else if (known(team_id)) errors.push(`"${team_id}" is a suggested team, so it can't copy "${like}". Use a new team_id for a copy.`);
      }
    }
    if (autonomous) {
      if (plan.profile_id !== undefined && plan.profile_id !== profile_id) errors.push("PLAN cannot change profile_id.");
      if (plan.complexity !== complexity) errors.push(`PLAN cannot change mission complexity. Use "${complexity}".`);
    }
    errors.push(...trustProblems(sw.config.minimum_gate_trust, plan.gates));
    errors.push(...missingRequiredGates(plan, requirements.gates, autonomous, secured(sw)));
    for (const gate of plan.gates) {
      if (autonomous && gate.check?.type === "command" && gate.check.report &&
          !requirements.gates.some(g => g.gate_id === gate.gate_id && isDeepStrictEqual(g.check, gate.check))) {
        errors.push(`Gate "${gate.gate_id}" has an unapproved report. Copy the required gate exactly or leave out report.`);
      }
      const problem = gate.check && checkProblem(gate.check, sw, this.executionFor(sw));
      if (problem) forbidden.push(`Gate "${gate.gate_id}": ${problem}.`);
    }
    const minFloor = requirements.floor;
    if (minFloor) {
      const strict = opts?.strict_staffing === true;
      if (sw.limits.max_teams < minFloor.min_teams) {
        const msg =
          `max_teams (${sw.limits.max_teams}) is below the published ${complexity} minimum of ${minFloor.min_teams} teams for "${profile_id}"; ` +
          `the full staffing floor is impossible under these limits (floors are never clamped to limits).`;
        if (strict) forbidden.push(msg);
        else warnings.push(msg);
      }
      const effectiveMinTeams = strict ? minFloor.min_teams : Math.min(minFloor.min_teams, sw.limits.max_teams);
      if (plan.teams.length < effectiveMinTeams) {
        const msg = `Plan has ${plan.teams.length} team(s), below recommended minimum (${effectiveMinTeams}) for ${complexity} complexity in "${profile_id}".`;
        if (strict) errors.push(msg);
        else warnings.push(msg);
      }
      if (totalSpecialists < minFloor.min_specialists) {
        const msg = `Plan has ${totalSpecialists} specialist(s), below recommended minimum (${minFloor.min_specialists}) for ${complexity} complexity in "${profile_id}".`;
        if (strict) errors.push(msg);
        else warnings.push(msg);
      }
    }

    return { errors: [...forbidden, ...errors], forbidden, warnings, totalSpecialists, assistedCheck };
  }

  private installPlan(plan: SwarmPlan, opts: { strict_staffing?: boolean } | undefined, autonomous: boolean) {
    const sw = this.getSwarm(plan.swarm_id);
    this.assertOpen(sw);
    if ((autonomous && sw.blackboard.plan) || this.planFrozenReason(sw)) {
      throw new Error("The plan is frozen after spawning or starting work. Initialize a new swarm to change it.");
    }
    plan = connectOrder(plan);
    const { warnings, totalSpecialists, assistedCheck } = this.validatePlan(sw, plan, opts, autonomous);
    indexGateResults(plan.gates, sw.failed_gate_results);

    // Store plan, contracts, style guide on blackboard
    sw.blackboard.plan = structuredClone(plan);
    // A swarm without a profile can still name one here.
    if (plan.profile_id && (sw.classification.requires_meta_prompt || plan.profile_id !== sw.classification.profile_id)) {
      const plan_tool_limits = profileToolLimits(this.profiles.get(plan.profile_id)) ?? [];
      sw.plan_requirements = { ...(sw.plan_requirements ?? { gates: [] }), plan_tool_limits };
    } else delete sw.plan_requirements?.plan_tool_limits;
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
    this.refreshDisclosure(sw);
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
    this.assertOpen(sw);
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

    const limits = this.toolLimits(sw);
    for (const pt of targetTeams) {
      const state = sw.teams[pt.team_id];
      const tmpl = findTeamTemplate(profile, pt.like ?? pt.team_id);

      const specialists: AgentInstance[] = [];
      for (const group of pt.specialists) {
        const sTmpl = tmpl?.specialists.find((s) => s.role_id === group.role_id);
        const allowed = toolLimit(limits, pt.like ?? pt.team_id, group.role_id);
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
            tool_allowlist: sw.execution ? grantedTools(sw, group.role_id, allowed) : sTmpl?.tool_allowlist ?? allowed ?? [],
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

      const leadOptions = {
        domain: plan.domain,
        missionSummary: sw.request,
        team: state,
        contracts: teamContracts,
        maxReviewRounds: sw.limits.max_review_rounds,
        styleGuide: sw.blackboard.style_guide,
        leadPersona: tmpl?.lead_persona,
      };
      const leadPrompt = assembleTeamLeadPrompt(leadOptions);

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
        review_prompt: assembleTeamLeadPrompt({ ...leadOptions, reviewOnly: true }),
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
    /**
     * Caller-preallocated task ID. Makes dispatch idempotent across restarts:
     * if a task with this ID already exists it is adopted (never duplicated or
     * silently re-executed), so a crash between persisting the dispatch mapping
     * and creating the task cannot produce a second task for the same work.
     */
    task_id?: string;
    /** An accepted task whose work this one corrects after a combined review. */
    replaces?: string;
  }): Promise<TaskRecord> {
    checkSchemaPatterns(params.task.output_schema);
    const sw = this.getSwarm(params.swarm_id);
    this.assertOpen(sw);
    this.assertExecutionAuthorized(sw);
    const missing = unknownReference(sw, params.task.reference_material);
    if (missing) throw new Error(missing);
    const team = sw.teams[params.team_id];
    if (!team) throw new Error(`Unknown team_id "${params.team_id}".`);

    if (params.task_id !== undefined) {
      const idErr = validateSafeIdentifier(params.task_id, "task_id");
      if (idErr) throw new Error(idErr);
      const existing = sw.tasks[params.task_id];
      if (existing) {
        if (existing.team_id !== team.team_id) {
          throw new Error(`task_id "${params.task_id}" belongs to team "${existing.team_id}", not "${team.team_id}".`);
        }
        if (existing.specialist_role !== params.specialist_role ||
            (params.agent_id !== undefined && existing.agent_id !== params.agent_id)) {
          throw new Error(`task_id "${params.task_id}" already belongs to ${existing.agent_id} with role "${existing.specialist_role}".`);
        }
        // Idempotent adoption: recorded work is never duplicated. Accepted or
        // reviewable tasks are returned as-is; live work settles through the
        // normal pump. A revision_requested task resumes its revision with the
        // same identity. Failed tasks are NOT auto-retried here — interrupted
        // work requires the explicit retryInterruptedTask path.
        if (params.execute !== false) {
          if (existing.status === "revision_requested") {
            this.transition(sw, existing, "queued");
          }
          // Explicit re-dispatch is the consent to resume a blocked task whose
          // dependencies are satisfied (e.g. its blocker was answered). Same
          // identity; a blocked task with unmet deps stays blocked.
          if (existing.status === "blocked" && this.depsMet(sw, existing)) {
            this.transition(sw, existing, "queued");
          }
          if (existing.status === "queued" && !this.depsMet(sw, existing)) {
            this.transition(sw, existing, "pending_deps");
          }
          if (existing.status === "queued" || existing.status === "running") {
            const deferred = this.completionFor(sw, existing.task_id);
            this.kickPump(sw);
            await deferred.promise;
          }
        }
        return this.currentTask(existing);
      }
    }

    if (team.specialists.length === 0) {
      throw new Error(`Team "${params.team_id}" has not been spawned yet. Call swarm_spawn_team first.`);
    }

    // Pick matching specialist instance (prefer idle instance of the requested role)
    let agent: AgentInstance | undefined;
    if (params.agent_id !== undefined) {
      agent = team.specialists.find((s) => s.agent_id === params.agent_id);
      if (!agent || agent.role_id !== params.specialist_role) {
        throw new Error(`agent_id "${params.agent_id}" does not match role "${params.specialist_role}" in team "${team.team_id}".`);
      }
    } else {
      const roleMatches = team.specialists.filter((s) => s.role_id === params.specialist_role);
      // New dispatches can arrive before the pump starts. Count assigned work
      // synchronously so a burst does not pin every task to the first idle agent.
      const loads = new Map<string, number>();
      for (const id of team.tasks) {
        const t = sw.tasks[id];
        if (t.status === "running" || t.status === "queued" || t.status === "pending_deps") {
          loads.set(t.agent_id, (loads.get(t.agent_id) ?? 0) + 1);
        }
      }
      agent = roleMatches.sort((a, b) =>
        (loads.get(a.agent_id) ?? 0) - (loads.get(b.agent_id) ?? 0) ||
        Number(b.status === "idle") - Number(a.status === "idle")
      )[0];
    }
    if (!agent) {
      throw new Error(
        `No specialist with role "${params.specialist_role}" in team "${params.team_id}". Available: ${team.specialists.map((s) => s.role_id).join(", ")}.`
      );
    }

    const taskId = params.task_id ?? shortId("task");
    const taskSpec: TaskSpec = { ...structuredClone(params.task) };
    if (params.replaces !== undefined) this.correct(sw, team.team_id, params.replaces, taskSpec);
    this.validateDependencies(sw, taskSpec, taskId);

    const unmetDeps = (taskSpec.depends_on ?? []).filter((depId) => sw.tasks[depId]?.status !== "accepted");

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
      execution_attempts: 0,
      created_at: nowIso(),
      updated_at: nowIso(),
    };

    sw.tasks[taskId] = record;
    if (params.replaces !== undefined) {
      const { replacements } = sw.change_review!, abandoned = sw.tasks[replacements[params.replaces]];
      // The new correction takes over. The merge must not wait for one that was rejected or failed.
      if (abandoned) abandoned.spec.optional = true;
      replacements[params.replaces] = taskId;
    }
    if (taskSpec.model) this.refreshDisclosure(sw);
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
      depends_on: taskSpec.depends_on ?? [],
    });

    // Prompt-only / queued path, or dependencies not yet met.
    if (params.execute === false || unmetDeps.length > 0) {
      record.resolved_alias = this.safeResolvePreview(sw.config, agent, taskSpec.model);
      record.prompt_used = this.assemblePreviewPrompt(sw, team, agent, record);
      this.checkpoint(sw);
      return record;
    }

    // Enqueue for the scheduler and await this task's execution. The pump
    // respects per-agent serialization, the global concurrency cap, and budget
    // admission, and automatically drains overflow as slots/agents free up, so a
    // fulfilled dispatch always settles in a reviewable/terminal state.
    const deferred = this.completionFor(sw, record.task_id);
    this.kickPump(sw);
    await deferred.promise;
    return this.currentTask(record);
  }

  /** Give a correction the work it replaces and the findings about it. */
  private correct(sw: SwarmRecord, teamId: string, replaced: string, spec: TaskSpec): void {
    const review = sw.change_review, old = Object.hasOwn(sw.tasks, replaced) ? sw.tasks[replaced] : undefined;
    if (!review || this.isAutonomousSwarm(sw)) throw new Error("replaces needs a combined review. Call swarm_review_change first.");
    if (old?.status !== "accepted" || old.team_id !== teamId) throw new Error(`replaces must name an accepted task of team "${teamId}".`);
    const successor = sw.tasks[review.replacements[replaced]];
    if (successor && !["rejected", "failed"].includes(successor.status)) throw new Error(`Task "${successor.task_id}" already replaces "${replaced}".`);
    spec.depends_on = [...new Set([...spec.depends_on ?? [], replaced])];
    // Findings can quote any task's work, so one private task keeps every correction on private models.
    if (Object.values(sw.tasks).some(t => t.spec.private)) spec.private = true;
    const findings = distinct(review.findings.filter(f => f.task_id === replaced)).slice(0, 12);
    if (findings.length) spec.inputs = { ...spec.inputs, untrusted_findings: findings };
  }

  /** Validate depends_on references and reject cycles so the task graph stays a DAG. */
  private validateDependencies(sw: SwarmRecord, spec: TaskSpec, newTaskId: string): void {
    const deps = spec.depends_on ?? [];
    if (deps.includes(newTaskId)) {
      throw new Error(`Task "${newTaskId}" cannot depend on itself.`);
    }
    const seen = new Set<string>();
    for (const depId of deps) {
      if (seen.has(depId)) {
        throw new Error(`Task "${newTaskId}" declares duplicate dependency "${depId}".`);
      }
      seen.add(depId);
      // hasOwn: inherited keys ("__proto__", "constructor") are not tasks.
      if (!Object.hasOwn(sw.tasks, depId)) {
        throw new Error(`Task depends_on unknown task_id "${depId}". Dependencies must reference existing tasks.`);
      }
    }
    if (deps.length === 0) return;

    // A brand-new task cannot be an ancestor of any existing task, so declaring
    // dependencies on existing tasks preserves the DAG as long as the existing
    // graph is acyclic. Verify that with a three-color DFS reachable from the deps.
    const state = new Map<string, 0 | 1>(); // 0 = visiting, 1 = done
    const hasCycle = (id: string): boolean => {
      if (state.get(id) === 1) return false;
      if (state.get(id) === 0) return true;
      state.set(id, 0);
      for (const next of sw.tasks[id]?.spec.depends_on ?? []) {
        if (hasCycle(next)) return true;
      }
      state.set(id, 1);
      return false;
    };
    for (const depId of deps) {
      if (hasCycle(depId)) {
        throw new Error(`Dependency cycle detected involving task "${depId}".`);
      }
    }
  }

  private isAgentBusy(sw: SwarmRecord, agentId: string): boolean {
    return Object.values(sw.tasks).some((t) => t.agent_id === agentId && t.status === "running");
  }

  private runningCount(sw: SwarmRecord): number {
    return Object.values(sw.tasks).filter((t) => t.status === "running").length;
  }

  private depsMet(sw: SwarmRecord, task: TaskRecord): boolean {
    return (task.spec.depends_on ?? []).every((id) => sw.tasks[id]?.status === "accepted");
  }

  private canRun(sw: SwarmRecord, task: TaskRecord): { ok: boolean; reason?: string } {
    if (task.status !== "queued") return { ok: false, reason: "not_queued" };
    if (!this.depsMet(sw, task)) return { ok: false, reason: "pending_deps" };
    if (this.isAgentBusy(sw, task.agent_id)) return { ok: false, reason: "agent_busy" };
    if (this.runningCount(sw) >= sw.limits.max_concurrent_specialists) return { ok: false, reason: "concurrency_cap" };
    const snap = this.budgets.get(sw.swarm_id)!.snapshot(sw.config);
    if (task.spec.optional && snap.freeze_95_triggered) return { ok: false, reason: "frozen_budget" };
    // Hard budget admission is enforced atomically by the call pipeline
    // (reservation/reconciliation); an unfunded task fails there and settles.
    return { ok: true };
  }

  /** Enforce the strict task state machine and emit an auditable transition event. */
  private transition(sw: SwarmRecord, task: TaskRecord, to: TaskStatus): void {
    const from = task.status;
    const allowed = TASK_TRANSITIONS[from] ?? [];
    if (!allowed.includes(to)) {
      throw new Error(`Illegal task transition "${from}" -> "${to}" for task ${task.task_id}.`);
    }
    task.status = to;
    task.updated_at = nowIso();
    this.emit(sw, "task_state_changed", { task_id: task.task_id, from, to });
  }

  private assemblePreviewPrompt(sw: SwarmRecord, team: TeamState, agent: AgentInstance, record: TaskRecord): string {
    const relevantContracts = Object.values(sw.blackboard.contracts).filter(
      (c) => c.from_team === team.team_id || c.to_team === team.team_id
    );
    const assembled = assembleSpecialistPrompt({
      agent,
      teamName: team.name,
      missionOneLiner: sw.request,
      task: record.spec,
      conventions: sw.blackboard.style_guide,
      outOfScope: team.does_not_own,
      relevantContracts,
      referenceMaterial: record.spec.reference_material && references(sw, record.spec.reference_material),
      upstreamArtifacts: this.collectUpstreamArtifacts(sw, record),
    });
    return `${assembled.system}\n\n---\n\n${assembled.user}`;
  }

  private collectUpstreamArtifacts(sw: SwarmRecord, task: TaskRecord): UpstreamArtifactView[] {
    const out: UpstreamArtifactView[] = [];
    for (const depId of task.spec.depends_on ?? []) {
      const dep = sw.tasks[depId];
      const art = sw.artifacts?.[depId];
      if (dep?.status === "accepted" && art && (!dep.spec.private || task.spec.private || sw.config.privacy?.default_private)) {
        out.push({
          task_id: depId,
          role_id: dep.specialist_role,
          objective: dep.spec.objective,
          version: art.version,
          deliverable: art.deliverable,
        });
      }
    }
    return out;
  }

  /**
   * Scoped mailbox consumption: return and mark consumed only the unconsumed
   * messages addressed directly to this agent. Broadcasts are left for the
   * team/orchestrator runtimes. Consumed messages are never re-delivered.
   */
  consumeMessages(swarmId: string, agentId: string): SwarmMessage[] {
    const sw = this.getSwarm(swarmId);
    this.assertOpen(sw);
    const out: SwarmMessage[] = [];
    // Host mail is append-only. Index new arrivals once, including on resume.
    const index = this.mailIndex.get(sw) ?? { cursor: 0, inboxes: new Map<string, SwarmMessage[]>() };
    this.mailIndex.set(sw, index);
    while (index.cursor < sw.blackboard.messages.length) {
      const m = sw.blackboard.messages[index.cursor++];
      if (m.consumed_by) continue;
      const inbox = index.inboxes.get(m.to) ?? [];
      inbox.push(m);
      index.inboxes.set(m.to, inbox);
    }
    const pending = index.inboxes.get(agentId) ?? [];
    index.inboxes.delete(agentId);
    for (const m of pending) {
      if (m.consumed_by) continue;
      if (m.to === agentId) {
        m.consumed_by = agentId;
        m.consumed_at = nowIso();
        out.push(m);
        this.emit(sw, "message_consumed", { message_id: m.message_id, agent_id: agentId, from: m.from });
      }
    }
    if (out.length > 0) {
      sw.updated_at = nowIso();
      this.checkpoint(sw);
    }
    return out;
  }

  private async executeTask(sw: SwarmRecord, record: TaskRecord, priorFeedback?: string[]): Promise<void> {
    const team = sw.teams[record.team_id];
    const agent = assignedSpecialist(team, record);
    const budget = this.budgets.get(sw.swarm_id)!;

    const snap = budget.snapshot(sw.config);
    if (record.spec.optional && snap.freeze_95_triggered) {
      this.transition(sw, record, "frozen_budget");
      this.addIssue(sw, "warning", team.team_id, `Optional task ${record.task_id} frozen due to >=95% budget usage.`);
      this.checkpoint(sw);
      return;
    }

    // Consume the scoped mailbox and gather accepted upstream artifacts BEFORE
    // assembling the prompt, so both reach the provider request.
    const mailbox = this.consumeMessages(sw.swarm_id, agent.agent_id);
    const messages: MailboxMessageView[] = mailbox.map((m) => ({ from: m.from, subject: m.subject, body: m.body }));
    const upstreamArtifacts = this.collectUpstreamArtifacts(sw, record);
    const feedback = priorFeedback ?? record.revision_feedback;

    const relevantContracts = Object.values(sw.blackboard.contracts).filter(
      (c) => c.from_team === team.team_id || c.to_team === team.team_id
    );

    const previewAlias = this.safeResolvePreview(sw.config, agent, record.spec.model);
    const previewEntry = sw.config.models[previewAlias];
    const previewCaps = previewEntry && this.adapters.has(previewEntry.provider)
      ? this.adapters.get(previewEntry.provider)!.capabilities(previewEntry)
      : undefined;

    // The spawned allowlist already reflects the swarm grant and the profile.
    const granted = grantedTools(sw, agent.role_id).filter((tool) => agent.tool_allowlist.includes(tool));
    const tools = toolsForTask(sw, record, granted, this.executionFor(sw));
    if (!tools.required && !previewCaps?.tool_calling) tools.defs = [];
    announce(sw, record);
    const talks = sw.limits.communication !== false && !worksAlone(sw);
    if (tools.defs.length && talks) tools.defs.push(updateTool);

    const assembled = assembleSpecialistPrompt({
      agent,
      teamName: team.name,
      missionOneLiner: sw.request,
      task: record.spec,
      conventions: sw.blackboard.style_guide,
      outOfScope: team.does_not_own,
      relevantContracts,
      schemaSent: true,
      tools: tools.defs.map((t) => t.name),
      privateCopy: sw.execution?.isolation === "task",
      priorFeedback: feedback,
      includeActionsConvention: previewCaps ? !previewCaps.tool_calling : false,
      referenceMaterial: record.spec.reference_material && references(sw, record.spec.reference_material),
      upstreamArtifacts,
      messages,
    });

    const withheld = (record.spec.depends_on ?? []).filter(id => sw.tasks[id]?.status === "accepted" && sw.tasks[id].spec.private &&
      !record.spec.private && !sw.config.privacy?.default_private);
    if (withheld.length) {
      assembled.user += `\n\nPrivate upstream work is not shown: ${withheld.join(", ")}. If you can't do the task without it, say so in needs.`;
    }
    if (talks) {
      // Every attempt starts a new conversation, so it needs earlier updates again.
      record.update_receipts = [];
      delete record.crew_updates;
      assembled.system += "\n" + instructions(tools.defs.length > 0, sw.limits.message_chars);
      assembled.user += receive(sw, record);
    }
    record.prompt_used = `${assembled.system}\n\n---\n\n${assembled.user}`;
    record.resolved_alias = previewAlias;
    record.execution_attempts = (record.execution_attempts ?? 0) + 1;
    // Without a copy to go on with, a new one starts from the shared files.
    if (sw.execution?.isolation === "task" && !record.copy_id) record.discarded_log = sw.tool_log?.length;
    record.started_at = nowIso();

    // Mark running synchronously (before any await) so concurrent dispatch/drain
    // observes the agent as busy and the global slot as taken.
    this.transition(sw, record, "running");
    agent.status = "working";
    this.emit(sw, "task_started", {
      task_id: record.task_id,
      agent_id: agent.agent_id,
      attempt: record.execution_attempts,
      upstream_artifacts: upstreamArtifacts.map((a) => `${a.task_id}@v${a.version}`),
      messages_consumed: mailbox.length,
    });
    // Durable checkpoint BEFORE the provider call so a crash mid-execution is recoverable.
    this.checkpoint(sw);

    const userContent: Array<{ type: "text"; text: string } | { type: "image"; media_type: string; data_base64: string }> = [
      { type: "text", text: assembled.user },
    ];
    for (const att of record.spec.attachments ?? []) {
      userContent.push({ type: "image", media_type: att.media_type, data_base64: att.data_base64 });
    }

    try {
      const files = await this.startingFiles(sw, record, tools);
      if (files) userContent.push({ type: "text", text: files });
      if (sw.final) return this.reconcileLateUsage(sw);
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
          needs_tools: tools.required,
        },
        request: {
          system: assembled.system,
          messages: [{ role: "user", content: userContent }],
          response_format: { type: "json", schema: record.spec.output_schema ??
            envelopeSchema({ tools: tools.defs.length > 0, updates: talks }) },
          attachments: record.spec.attachments,
          ...(tools.defs.length ? { tools: tools.defs } : {}),
        },
        callbacks: {
          onEvent: (type, payload) => this.emit(sw, type, payload),
          onLog: (entry) => sw.call_logs.push(entry),
          onActivity: this.acting(sw, agent.agent_id),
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
          peerDigest: () => receive(sw, record),
          resetTools: sw.execution?.isolation === "task" ? async () => {
            await this.releaseCopy(sw, record);
            delete record.workspace_changes;
            record.discarded_log = sw.tool_log?.length;
          } : undefined,
          refreshRequest: Array.isArray(record.spec.inputs?.files) ? async (req) => {
            const { content } = req.messages[0];
            const at = content.findIndex((c) => c.type === "text" && c.text.startsWith(FILES_HEADING));
            const fresh = await this.startingFiles(sw, record, tools);
            content.splice(at < 0 ? content.length : at, 1, ...(fresh ? [{ type: "text" as const, text: fresh }] : []));
          } : undefined,
          // A malformed update is dropped later. It must not fail the work.
          replySchema: record.spec.output_schema ?? SPECIALIST_ENVELOPE_SCHEMA,
          // A question or a read is pointless without its answer.
          sendsOnly: ({ name, input }) => name === "swarm_message" || (name === "peer_update" && !input?.read && input?.kind !== "question"),
          toolExecutor: (call) => this.executeTool(sw, record, agent, tools, call),
        },
      });

      if (sw.final) return this.reconcileLateUsage(sw);
      const env = (result.parsed_json ?? {
        status: "complete",
        deliverable: { text: result.response.text },
        assumptions: [],
        needs: [],
        self_check: { passed: true, notes: "" },
      }) as SpecialistEnvelope;

      record.resolved_alias = result.produced_by.alias;
      record.produced_by = result.produced_by;
      recordAuthor(sw.config, record, result.produced_by);
      const { updates, ...clean } = env;
      if (updates !== undefined && sw.limits.communication !== false) {
        if (!Array.isArray(updates)) this.emit(sw, "update_dropped", { task_id: record.task_id, error: "Expected array" });
        else {
          for (const update of updates.slice(0, 64)) this.sendUpdate(sw, record, update, false);
          if (updates.length > 64) this.emit(sw, "update_dropped", { task_id: record.task_id, error: "Update overflow" });
        }
      }
      if (record.copy_id) {
        const copy = await this.taskCopy(sw, record);
        record.workspace_changes = await copy.ws.exclusive(() => copy.summary());
        if (sw.final) return this.reconcileLateUsage(sw);
      }
      const written = this.written.get(record);
      if (written) record.untrusted_diff = showChanges([...written.values()]) || undefined;
      record.envelope = clean;
      record.raw_text = redactSecrets(updates === undefined ? result.response.text : JSON.stringify(clean));
      record.error = undefined;
      record.completed_at = nowIso();

      if (env.status === "blocked") {
        this.transition(sw, record, "blocked");
        agent.status = "blocked";
        this.addIssue(sw, "blocker", agent.agent_id, `Task ${record.task_id} blocked`, `Needs: ${(env.needs ?? []).join("; ")}`);
        this.emit(sw, "task_blocked", { task_id: record.task_id, needs: env.needs ?? [] });
      } else {
        this.transition(sw, record, "awaiting_review");
        agent.status = "idle";
        this.emit(sw, "task_completed", { task_id: record.task_id, status: "awaiting_review" });
      }
    } catch (e) {
      if (sw.final) return this.reconcileLateUsage(sw);
      const err = e as Error & { code?: string; retryable?: boolean };
      const msg = record.copy_id ? publicError(err) : redactSecrets(err.message);
      record.error = { code: (err.code as never) ?? "unknown", message: msg, retryable: Boolean(err.retryable) };
      record.completed_at = nowIso();
      this.transition(sw, record, "failed");
      agent.status = "idle";
      this.addIssue(sw, "error", agent.agent_id, `Task ${record.task_id} failed`, msg);
      this.emit(sw, "task_failed", { task_id: record.task_id, code: record.error.code, message: msg });
    }

    record.updated_at = nowIso();
    this.checkpoint(sw);
  }

  private sendUpdate(sw: SwarmRecord, task: TaskRecord, raw: unknown, retry = true) {
    const result = publish(sw, task, raw, retry);
    if ("error" in result) this.emit(sw, "update_dropped", { task_id: task.task_id, error: result.error });
    if ("id" in result && sw.updates?.at(-1)?.kind === "interface_change") {
      // One issue per team. A change can affect every task of a linked team.
      const affected = new Map<string, string[]>();
      for (const target of Object.values(sw.tasks)) {
        if (target.status === "accepted" && lateChanges(sw, target).some(u => u.id === result.id))
          affected.set(target.team_id, [...(affected.get(target.team_id) ?? []), target.task_id]);
      }
      const secret = task.spec.private || sw.config.privacy?.default_private;
      for (const [team, ids] of affected) {
        const more = ids.length > 10 ? ` and ${ids.length - 10} more` : "";
        this.addIssue(sw, "warning", team, `Check accepted work against interface update ${result.id} from ${task.task_id}: ${ids.slice(0, 10).join(", ")}${more}.` +
          (secret ? "" : ` The specialist wrote: ${JSON.stringify(sw.updates.at(-1)!.body.slice(0, 1000))}`));
      }
    }
    if ("id" in result && sw.updates?.at(-1)?.kind === "question") this.questionHandlers.get(sw)?.(task);
    return result;
  }

  private readonly copies = new WeakMap<TaskRecord, Promise<TaskCopy>>();
  private readonly merging = new Set<TaskRecord>();

  private taskCopy(sw: SwarmRecord, task: TaskRecord) {
    const runtime = this.executionFor(sw);
    if (!runtime || sw.final || sw.execution?.isolation !== "task") throw Error("Task workspace is unavailable.");
    let pending = this.copies.get(task);
    if (!pending) {
      pending = TaskCopy.open(runtime, sw, task, () => this.checkpoint(sw));
      this.copies.set(task, pending);
    }
    return pending;
  }

  private async releaseCopy(sw: SwarmRecord, task: TaskRecord) {
    const pending = this.copies.get(task);
    const runtime = this.executionFor(sw);
    const id = task.copy_id;
    if (!id || !runtime || task.pending_merge) {
      if (pending && !id) {
        await pending.catch(() => undefined);
        if (task.copy_id) await this.releaseCopy(sw, task);
      }
      return;
    }
    this.copies.delete(task);
    delete task.copy_id;
    task.retired_copy = id;
    const copy = pending && await pending.catch(() => undefined);
    const remove = () => discard(runtime, sw, task, id);
    try {
      if (copy) await copy.ws.exclusive(remove);
      else await remove();
      if (task.retired_copy === id) delete task.retired_copy;
    } catch { /* Never delete an unverified copy or one with an outstanding command. */ }
  }

  private finishCopies(sw: SwarmRecord) {
    const tasks = Object.values(sw.tasks);
    const lost = tasks.filter(t => t.unmerged || t.status !== "accepted" && t.copy_id);
    if (lost.length && sw.final) {
      const warning = "Unmerged task work discarded or retained for safety: " +
        lost.slice(0, 20).map(t => t.task_id).join(", ") + " (" + lost.length + " tasks).";
      sw.final.summary += " " + warning;
      getAutonomyState(sw)?.notes.push(warning);
    }
    for (const task of tasks) if (task.copy_id || this.copies.has(task)) void this.releaseCopy(sw, task);
  }

  /** Return tool refusals as data so the model can correct them within the attempt. */
  private async executeTool(sw: SwarmRecord, task: TaskRecord, agent: AgentInstance, tools: TaskTools, call: ToolCall): Promise<unknown> {
    if (call.name === "peer_update" && tools.defs.some(d => d.name === call.name)) {
      const result = this.sendUpdate(sw, task, call.input);
      this.checkpoint(sw);
      return result;
    }
    if (call.name === "swarm_message") {
      if (call.input?.to !== undefined && !["lead", `${task.team_id}_lead`].includes(String(call.input.to)))
        return { ok:false, error:"Use peer_update for peers or contact your lead." };
      if (task.spec.private && !sw.config.privacy?.default_private) return { ok: false, error: "Private task" };
      const args = call.input;
      if (typeof args?.body !== "string" || !args.body.trim()) return { ok: false, error: "Expected message body" };
      return this.sendMessage({
        swarm_id: sw.swarm_id,
        from: agent.agent_id,
        to: String(args.to ?? "lead"),
        body: String(args.body ?? ""),
        subject: args.subject ? String(args.subject) : undefined,
      });
    }
    const started = Date.now();
    this.act(sw, agent.agent_id, { state: "tool", tool: call.name.slice(0, 64), target: redactSecrets(toolTarget(call.input)).slice(0, 200) });
    let result: Record<string, unknown>;
    let detail: Record<string, unknown>;
    let ok = false;
    let mutated = false;
    let written = this.written.get(task);
    if (!written && call.name === "fs_write") this.written.set(task, written = new Map());
    try {
      if (sw.final) throw new Error("The swarm has stopped.");
      // A resume replaces the record. Work still running on the old one loses its tools.
      const { isolated, workspace } = this.workspaceFor(sw, task, tools);
      const outcome = await callTool(sw, tools, workspace, call.name, call.input, this.toolSignal(sw), !this.isAutonomousSwarm(sw) || !!changeReviewOf(sw), isolated ? undefined : written);
      ({ result, summary: detail, mutated } = outcome);
      if (isolated) mutated = false;
      ok = result.ok !== false;
    } catch (e) {
      const error = publicError(e);
      result = { ok: false, error };
      detail = { error };
    }
    if (mutated) sw.workspace_revision = (sw.workspace_revision ?? 0) + 1;
    (sw.tool_log ??= []).push({
      timestamp: nowIso(), task_id: task.task_id, agent_id: agent.agent_id, attempt: task.execution_attempts ?? 1,
      tool: call.name.slice(0, 64), ok, duration_ms: Date.now() - started, detail,
    });
    this.act(sw, agent.agent_id, { state: "thinking" });
    this.emit(sw, "tool_called", { task_id: task.task_id, agent_id: agent.agent_id, tool: call.name.slice(0, 64), ok });
    if (mutated) this.checkpoint(sw);
    return result;
  }

  private workspaceFor(sw: SwarmRecord, task: TaskRecord, tools: TaskTools) {
    const runtime = this.executionFor(sw);
    const isolated = sw.execution?.isolation === "task" && (tools.granted.has("fs_write") || tools.granted.has("run_command"));
    const workspace = runtime && sw.execution ? () => isolated
      ? this.taskCopy(sw, task).then(copy => copy.ws) : runtime.workspace(sw.execution!.workspace) : undefined;
    return { isolated, workspace };
  }

  /**
   * Contents of the files a task names in inputs.files, so its first step can
   * be work instead of reading. Only what the specialist could read itself.
   */
  private async startingFiles(sw: SwarmRecord, task: TaskRecord, tools: TaskTools): Promise<string | undefined> {
    const named = task.spec.inputs?.files;
    if (!Array.isArray(named) || !tools.granted.has("fs_read") || !tools.defs.length) return undefined;
    const paths = [...new Set(named.filter((p): p is string => typeof p === "string" && !!p))].slice(0, MAX_STARTING_FILES);
    const { workspace } = this.workspaceFor(sw, task, tools);
    if (!paths.length || !workspace) return undefined;
    const files: Array<{ path: string; sha256: string; text: string }> = [];
    try {
      const ws = await workspace();
      let room = MAX_STARTING_CHARS;
      await ws.exclusive(() => {
        for (const path of paths) {
          try {
            const { path: shown, sha256, text, next_offset } = ws.read(path);
            // Part of a file would invite edits to text the specialist hasn't seen.
            if (next_offset !== null || text.length > room || files.some((f) => f.path === shown)) continue;
            room -= text.length;
            files.push({ path: shown, sha256, text });
          } catch { /* Not there yet, or not readable. The specialist finds out if it tries. */ }
        }
      });
    } catch { return undefined; }
    if (!files.length) return undefined;
    for (const { path, sha256 } of files) {
      (sw.tool_log ??= []).push({ timestamp: nowIso(), task_id: task.task_id, agent_id: task.agent_id, attempt: task.execution_attempts ?? 1,
        tool: "fs_read", ok: true, duration_ms: 0, detail: { path, sha256, given: true } });
    }
    return `${FILES_HEADING}Current contents, as fs_read returns them. Don't read these again unless they change.\n${untrustedData(files)}`;
  }

  private toolSignal(sw: SwarmRecord): AbortSignal {
    let stop = this.toolStops.get(sw.swarm_id);
    if (!stop) this.toolStops.set(sw.swarm_id, stop = new AbortController());
    return stop.signal;
  }

  /**
   * Run every gate check in the plan and store the evidence. Merging reads only
   * this evidence, so a caller that skips this step fails closed.
   */
  async runGateChecks(swarmId: string, signal?: AbortSignal): Promise<void> {
    const sw = this.getSwarm(swarmId);
    this.assertOpen(sw);
    const gates = (sw.blackboard.plan?.gates ?? []).filter((g): g is AcceptanceGate & { check: GateCheck } => Boolean(g.check));
    if (!gates.length) return;
    this.assertIdle(sw);
    const stop = this.toolSignal(sw);
    this.emit(sw, "gate_check_started", { gates: gates.map(g => g.gate_id) });
    let batch: Awaited<ReturnType<typeof runChecks>>;
    try {
      batch = await runChecks(sw, gates, this.executionFor(sw), signal ? AbortSignal.any([stop, signal]) : stop);
    } catch (error) {
      if (!sw.final) this.emit(sw, "gate_check_stopped", {});
      throw error;
    }
    if (sw.final) return;
    sw.gate_evidence = batch;
    for (const [gate_id, evidence] of Object.entries(batch)) {
      this.emit(sw, "gate_checked", { gate_id, passed: evidence.passed, exit_code: evidence.exit_code });
    }
    this.checkpoint(sw);
  }

  /** Transition every pending_deps task whose dependencies are all accepted to queued. */
  private unblockReady(sw: SwarmRecord): string[] {
    const unblocked: string[] = [];
    for (const task of Object.values(sw.tasks)) {
      if (task.status !== "pending_deps") continue;
      if (this.depsMet(sw, task)) {
        this.transition(sw, task, "queued");
        unblocked.push(task.task_id);
        this.emit(sw, "deps_unblocked", { task_id: task.task_id, depends_on: task.spec.depends_on ?? [] });
      }
    }
    return unblocked;
  }

  /**
   * Dependents of a rejected task can never run; mark the whole transitive
   * pending_deps chain blocked so no task is left waiting on an upstream that
   * can never be accepted.
   */
  private blockDependents(sw: SwarmRecord, rejectedId: string): void {
    const poisoned = new Set<string>([rejectedId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const task of Object.values(sw.tasks)) {
        if (task.status !== "pending_deps") continue;
        const via = (task.spec.depends_on ?? []).find((id) => poisoned.has(id));
        if (via === undefined) continue;
        this.transition(sw, task, "blocked");
        poisoned.add(task.task_id);
        this.addIssue(sw, "blocker", task.team_id, `Task ${task.task_id} blocked: upstream ${rejectedId} rejected.`);
        this.emit(sw, "task_blocked", { task_id: task.task_id, reason: "upstream_rejected", upstream: rejectedId, via });
        changed = true;
      }
    }
  }

  private registerArtifact(sw: SwarmRecord, task: TaskRecord): number {
    sw.artifacts = sw.artifacts ?? {};
    const existing = sw.artifacts[task.task_id];
    const version = (existing?.version ?? 0) + 1;
    const artifact: ArtifactRecord = {
      artifact_id: existing?.artifact_id ?? shortId("art"),
      task_id: task.task_id,
      swarm_id: sw.swarm_id,
      team_id: task.team_id,
      role_id: task.specialist_role,
      version,
      deliverable: task.envelope?.deliverable ?? null,
      produced_by: task.produced_by,
      objective: task.spec.objective,
      accepted_at: nowIso(),
      content_ref: artifactRef(task.envelope?.deliverable),
    };
    sw.artifacts[task.task_id] = artifact;
    task.artifact_version = version;
    this.emit(sw, "artifact_registered", { task_id: task.task_id, artifact_id: artifact.artifact_id, version });
    return version;
  }

  async reviewTask(params: {
    swarm_id: string;
    task_id: string;
    verdict: "accept" | "revise" | "reject";
    feedback?: string[];
    reviewer?: string;
    auto_redispatch?: boolean;
  }, runtime?: ProducedBy): Promise<{
    task: TaskRecord;
    escalated: boolean;
    message: string;
    unblocked_tasks: string[];
  }> {
    const sw = this.getSwarm(params.swarm_id);
    this.assertOpen(sw);
    this.assertExecutionAuthorized(sw);
    const task = sw.tasks[params.task_id];
    if (!task) throw new Error(`Unknown task_id "${params.task_id}".`);
    const team = sw.teams[task.team_id];

    // Strict review gate: only a task that actually executed and produced a
    // deliverable (awaiting_review) can be reviewed. This prevents accepting
    // nonexistent work and treating unreviewed output as accepted.
    if (task.status !== "awaiting_review") {
      throw new Error(
        `Task ${task.task_id} is not reviewable (status="${task.status}"). Only tasks in "awaiting_review" with a deliverable can be reviewed.`
      );
    }
    if (!task.envelope || task.envelope.deliverable == null) {
      throw new Error(`Task ${task.task_id} has no reviewable deliverable.`);
    }

    if (this.merging.has(task)) throw Error("Task review already in progress.");
    if (task.workspace_changes && !task.copy_id) throw Error("Task workspace is missing. Cannot review.");
    if (task.pending_merge && (!task.copy_id || !task.workspace_changes ||
        task.reviews.at(-1)?.verdict !== "accept" || params.verdict !== "accept")) {
      throw Error("Resume the interrupted merge first.");
    }
    const record = () => {
      const evidence = reviewEvidence(sw.config, task, (params.reviewer ?? `${team.team_id}_lead`).trim(), runtime);
      task.review_rounds += 1;
      task.reviews.push({
        round: task.review_rounds,
        ...evidence,
        verdict: params.verdict,
        feedback: params.feedback ?? [],
        timestamp: nowIso(),
      });
      this.emit(sw, "review_recorded", { task_id: task.task_id, round: task.review_rounds, verdict: params.verdict, ...evidence });
      sw.phase = "REVIEW";
    };
    let escalated = false;
    let message = "";
    let unblocked: string[] = [];

    const recovering = Boolean(task.pending_merge);
    const accept = () => {
      delete task.unmerged;
      delete task.untrusted_diff; // Only reviewers need it.
      this.written.delete(task);
      this.transition(sw, task, "accepted");
      if (sw.limits.communication !== false && lateChanges(sw, task).length)
        this.addIssue(sw, "warning", task.team_id, `Check task ${task.task_id} for interface changes missed during review.`);
      // A prior blocked envelope is resolved only by acceptance of that exact
      // task. Unrelated blockers (including those from the same agent) remain.
      for (const issue of sw.blackboard.issues) {
        if (issue.status === "open" && issue.severity === "blocker" &&
            issue.source === task.agent_id && issue.summary === `Task ${task.task_id} blocked`) {
          issue.status = "resolved";
          this.emit(sw, "issue_resolved", { issue_id: issue.issue_id, task_id: task.task_id });
        }
      }
      const version = this.registerArtifact(sw, task);
      message = `Task ${task.task_id} accepted on round ${task.review_rounds} (artifact v${version}).`;
      this.emit(sw, "task_accepted", { task_id: task.task_id, round: task.review_rounds, artifact_version: version });
      unblocked = this.unblockReady(sw);
      // Automatically execute newly unblocked requested tasks in the background.
      if (unblocked.length > 0 && !recovering) {
        this.kickPump(sw);
      }
    };

    let conflicts: string[] = [];
    const mergingCopy = params.verdict === "accept" && !!task.copy_id;
    if (mergingCopy) {
      const agent = assignedSpecialist(team, task);
      if (!agent.tool_allowlist.some(t => t === "fs_write" || t === "run_command"))
        throw Error("Resume requires the task's write or command grant to merge.");
      this.merging.add(task);
      try {
        if (task.pending_merge) verifyAcceptedReview(sw.config, { ...task, status: "accepted" });
        const copy = await this.taskCopy(sw, task);
        const check = () => {
          this.assertOpen(sw);
          if (!this.executionFor(sw)) throw Error("Swarm replaced during merge.");
          if (sw.checkpoint_path) this.assertCheckpointOwnership(sw.checkpoint_path);
        };
        // Scanning private files must not queue behind unrelated merges.
        const changes = recovering ? undefined : await copy.ws.exclusive(() => copy.changes());
        conflicts = await copy.main.exclusive(async () => {
          check();
          if (Object.values(sw.tasks).some(t => t !== task && t.pending_merge)) throw Error("Resume the interrupted merge first.");
          const problems = await copy.ws.exclusive(() => copy.merge(task, changes, key => {
            record();
            task.pending_merge = key;
            this.checkpoint(sw);
          }, check));
          check();
          if (!problems.length) {
            delete task.pending_merge;
            delete task.workspace_changes!.untrusted_diff; // Only reviewers need it.
            task.workspace_changes!.merged_revision = sw.workspace_revision = (sw.workspace_revision ?? 0) + 1;
            accept();
            this.checkpoint(sw);
          }
          return problems;
        });
      } finally { this.merging.delete(task); }
      if (conflicts.length) {
        record();
        task.reviews.at(-1)!.merge_conflicts = conflicts;
        params = { ...params, verdict: "revise", feedback: [
          "Merge conflict. Start again from current main and reapply all intended edits.", ...conflicts,
        ] };
      }
    } else record();

    if (params.verdict === "accept") {
      if (!mergingCopy) accept();
    } else if (params.verdict === "revise") {
      if (task.review_rounds >= sw.limits.max_review_rounds) {
        this.transition(sw, task, "rejected");
        escalated = true;
        message = `Task ${task.task_id} hit max_review_rounds (${sw.limits.max_review_rounds}). Escalated to lead for reassignment or takeover.`;
        this.addIssue(sw, "warning", team.team_id, message, (params.feedback ?? []).join("; "));
        this.emit(sw, "review_failed", { task_id: task.task_id, rounds: task.review_rounds, escalated: true });
        this.blockDependents(sw, task.task_id);
      } else {
        this.transition(sw, task, "revision_requested");
        task.revision_feedback = params.feedback ?? [];
        message = `Task ${task.task_id} returned for revision (round ${task.review_rounds}/${sw.limits.max_review_rounds}).`;
        this.emit(sw, "review_failed", { task_id: task.task_id, rounds: task.review_rounds, escalated: false });
        if (conflicts.length) {
          task.unmerged = true;
          delete task.workspace_changes;
          const remove = this.releaseCopy(sw, task);
          this.checkpoint(sw);
          await remove;
        }
        if (params.auto_redispatch) {
          this.transition(sw, task, "queued");
          const deferred = this.completionFor(sw, task.task_id);
          this.kickPump(sw);
          await deferred.promise;
        }
      }
    } else {
      this.transition(sw, task, "rejected");
      escalated = true;
      message = `Task ${task.task_id} rejected. Reassign to a different specialist or take over.`;
      this.addIssue(sw, "error", team.team_id, message, (params.feedback ?? []).join("; "));
      this.emit(sw, "review_failed", { task_id: task.task_id, rounds: task.review_rounds, escalated: true });
      this.blockDependents(sw, task.task_id);
    }

    if (conflicts.length) message = "Merge conflict. " + message;
    if (params.verdict === "accept" && !runtime && !this.isAutonomousSwarm(sw) && Object.values(sw.tasks).every(t => t.status === "accepted" || t.spec.optional) &&
        sw.change_review?.basis !== reviewBasis(sw) && wroteCode(sw)) {
      message += " All tasks are accepted. Before swarm_merge, call swarm_review_change so that independent reviewers check the combined code.";
    }
    if (escalated && task.copy_id) task.unmerged = true;
    if (!mergingCopy || conflicts.length) {
      task.updated_at = nowIso();
      this.checkpoint(sw);
    }
    if (task.copy_id && (escalated || params.verdict === "accept")) await this.releaseCopy(sw, task);

    return {
      task: this.currentTask(task),
      escalated,
      message,
      unblocked_tasks: unblocked,
    };
  }

  private completionFor(sw: SwarmRecord, taskId: string): { promise: Promise<void>; resolve: () => void } {
    let m = this.completions.get(sw.swarm_id);
    if (!m) {
      m = new Map();
      this.completions.set(sw.swarm_id, m);
    }
    let d = m.get(taskId);
    if (!d) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      d = { promise, resolve };
      m.set(taskId, d);
    }
    return d;
  }

  /** Hold off resumes of this swarm while an autonomous loop works on it. */
  async whileRunning<T>(swarmId: string, run: () => Promise<T>): Promise<T> {
    this.activeRuns.set(swarmId, (this.activeRuns.get(swarmId) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const left = this.activeRuns.get(swarmId)! - 1;
      if (left) this.activeRuns.set(swarmId, left);
      else this.activeRuns.delete(swarmId);
    }
  }

  /** True once a resume has replaced this record. */
  private superseded(sw: SwarmRecord): boolean {
    const current = this.swarms.get(sw.swarm_id);
    return current !== undefined && current !== sw;
  }

  /** The task as it stands now. A resume may have replaced the one a caller waited on. */
  private currentTask(task: TaskRecord): TaskRecord {
    return this.swarms.get(task.swarm_id)?.tasks[task.task_id] ?? task;
  }

  private settleCompletion(sw: SwarmRecord, taskId: string): void {
    // The resume already released this record's callers.
    if (this.superseded(sw)) return;
    const m = this.completions.get(sw.swarm_id);
    const d = m?.get(taskId);
    if (d) {
      d.resolve();
      m!.delete(taskId);
    }
  }

  /** Start a task through the pipeline; settle its completion when it finishes. */
  private startTask(sw: SwarmRecord, task: TaskRecord, onSettled: () => void): void {
    void this.executeTask(sw, task)
      .catch((e) => {
        // executeTask handles provider errors internally; this guards against an
        // unexpected failure so a dispatched task never hangs or retries forever.
        if (task.status === "running" || task.status === "queued") {
          task.error = { code: "unknown", message: redactSecrets((e as Error).message), retryable: false };
          task.completed_at = nowIso();
          this.transition(sw, task, "failed");
          this.addIssue(sw, "error", task.agent_id, `Task ${task.task_id} failed unexpectedly`, task.error.message);
          // Saving may be what failed. Throwing here would be an unhandled
          // rejection, which ends the server process.
          try { this.checkpoint(sw); } catch { /* the issue above records the cause */ }
        }
      })
      .finally(() => {
        this.settleCompletion(sw, task.task_id);
        onSettled();
      });
  }

  private kickPump(sw: SwarmRecord): void {
    const current = this.pumps.get(sw.swarm_id);
    if (current) {
      current.wake();
      return;
    }

    // Register before starting tasks. A wake during a synchronous scan sets
    // dirty, while a wake during the wait also resolves that single waiter.
    let dirty = false;
    let resume: (() => void) | undefined;
    const wake = () => {
      dirty = true;
      resume?.();
    };
    let active = 0;
    const settled = () => {
      active--;
      wake();
    };
    const drain = async () => {
      try {
        do {
          dirty = false;
          active += this.fillSlots(sw, settled);
          if (!dirty && active > 0) {
            await new Promise<void>((resolve) => { resume = resolve; });
            resume = undefined;
          }
        } while (dirty);
        if (sw.final) return;
        this.checkpoint(sw);
        this.emit(sw, "queue_drained", {
          remaining_queued: Object.values(sw.tasks).filter((t) => t.status === "queued").length,
          pending_deps: Object.values(sw.tasks).filter((t) => t.status === "pending_deps").length,
        });
      } catch (e) {
        this.addIssue(sw, "error", "scheduler", `Scheduler pump failed: ${redactSecrets((e as Error).message)}`);
      } finally {
        if (!this.superseded(sw)) {
          this.pumps.delete(sw.swarm_id);
          if (dirty) this.kickPump(sw);
        }
      }
    };
    this.pumps.set(sw.swarm_id, { done: Promise.resolve().then(drain), wake });
  }

  private fillSlots(sw: SwarmRecord, settled: () => void): number {
    if (this.superseded(sw)) return 0;
    let started = 0;
    for (const task of Object.values(sw.tasks)) {
      if (task.status !== "queued") continue;
      if (sw.final || sw.phase === "DELIVER" || sw.phase === "TERMINATED") {
        this.settleCompletion(sw, task.task_id);
        continue;
      }
      const eligibility = this.canRun(sw, task);
      if (!eligibility.ok) {
        if (eligibility.reason === "frozen_budget") {
          this.transition(sw, task, "frozen_budget");
          this.addIssue(sw, "warning", task.team_id, `Optional task ${task.task_id} frozen due to >=95% budget usage.`);
          this.settleCompletion(sw, task.task_id);
          this.checkpoint(sw);
        }
        continue;
      }
      // executeTask marks the task running synchronously before its first await,
      // so later canRun checks in this loop observe the taken slot/agent.
      this.startTask(sw, task, settled);
      started++;
    }
    return started;
  }

  /** Integration contract: drain all eligible queued tasks and return the swarm record. */
  async runQueued(swarmId: string): Promise<SwarmRecord> {
    const sw = this.getSwarm(swarmId);
    this.assertOpen(sw);
    this.assertExecutionAuthorized(sw);
    this.unblockReady(sw);
    if (Object.values(sw.tasks).some((t) => t.status === "queued")) this.kickPump(sw);
    await this.waitForPump(swarmId);
    return sw;
  }

  /** Join existing work without scheduling additional tasks during cancellation. */
  private async waitForPump(swarmId: string): Promise<void> {
    // Join any replacement drain started while the previous one was exiting.
    let pump;
    while ((pump = this.pumps.get(swarmId))) await pump.done;
  }

  /**
   * Explicitly retry a task whose execution was interrupted by a restart.
   * Preserves task identity: the same task_id, spec, review history and
   * artifact lineage are reused (failed -> queued), never a replacement task.
   * Only failed-interrupted tasks are eligible, and the attempt bound refuses
   * unbounded replay of a task whose side effects are unknown. This is the
   * consented retry path; nothing here runs automatically on recovery.
   */
  retryInterruptedTask(swarmId: string, taskId: string): { task: TaskRecord; retried: boolean; reason?: string } {
    const sw = this.getSwarm(swarmId);
    this.assertOpen(sw);
    if (sw.execution?.isolation === "task") this.assertExecutionAuthorized(sw);
    const task = sw.tasks[taskId];
    if (!task) throw new Error(`Unknown task_id "${taskId}".`);
    if (!isInterruptedTask(task)) {
      throw new Error(
        `Task ${taskId} is not a failed-interrupted task (status="${task.status}"). Only tasks interrupted by a restart can be retried via retryInterruptedTask.`
      );
    }
    if ((task.execution_attempts ?? 0) >= MAX_INTERRUPTED_TASK_ATTEMPTS) {
      return { task, retried: false, reason: "attempt_cap" };
    }
    this.transition(sw, task, "queued");
    delete task.workspace_changes;
    this.emit(sw, "task_retry_queued", {
      task_id: taskId,
      next_attempt: (task.execution_attempts ?? 0) + 1,
      max_attempts: MAX_INTERRUPTED_TASK_ATTEMPTS,
    });
    this.logDecision(
      sw,
      "runtime",
      "system",
      `Interrupted task ${taskId} re-queued for explicit retry`,
      "Retry consented (retry_interrupted); same task identity preserved, no replacement task created."
    );
    this.checkpoint(sw);
    return { task, retried: true };
  }

  /**
   * A queued continuation owns its swarm before any runtime state exists.
   * Cancelling it before startup releases that claim. The event and persisted
   * state keep the boundary in force across pauses and checkpoint recovery.
   */
  private isAutonomousSwarm(sw: SwarmRecord): boolean {
    return this.autonomousOwners.has(sw.swarm_id) || getAutonomyState(sw) !== undefined ||
      sw.events.some((e) => e.type === "autonomy_started");
  }

  /**
   * Trust boundary for external (MCP) senders. MCP has no per-agent
   * authentication, so an external `from` is an assertion, never a verified
   * identity. Agent impersonation is refused on autonomous swarms (runtime
   * agents send in-process, bound to the executing agent) and under the
   * strict user-only policy. Other host-driven assertions stay allowed for
   * manual delegation compatibility but are marked `host_asserted`.
   */
  private assertExternalSender(sw: SwarmRecord, sender: { tier: Tier | "user" }, from: string): void {
    if (sender.tier === "user") return;
    if (this.isAutonomousSwarm(sw)) {
      this.emit(sw, "message_rejected", { from, reason: "agent_impersonation_autonomous" });
      throw new Error(
        `Sender provenance violation: swarm "${sw.swarm_id}" is autonomous; external MCP callers cannot send as agent "${from}". Runtime agents send in-process; external callers may only send as "user".`
      );
    }
    if (sw.message_policy === "user_only") {
      this.emit(sw, "message_rejected", { from, reason: "policy_user_only" });
      throw new Error(
        `Sender provenance violation: swarm "${sw.swarm_id}" restricts external senders to "user" (message_policy: "user_only"); cannot send as agent "${from}".`
      );
    }
  }

  /**
   * Enforces messaging rules mechanically (SWARM_MCP.md §5.4):
   * - Specialists message ONLY their lead.
   * - Leads message their specialists, the orchestrator, and contract-paired leads only.
   * - Orchestrator can message any lead or team.
   *
   * `opts.origin` marks the trust boundary: "runtime" (default) for in-process
   * runtime sends whose `from` is bound to the executing agent by the caller;
   * "mcp" for external tool calls, which pass the sender-provenance check and
   * are stamped `host_asserted` (agent) or `user`.
   */
  sendMessage(params: {
    swarm_id: string;
    from: string;
    to: string;
    body: string;
    subject?: string;
    contract_id?: string;
  }, opts?: { origin?: "runtime" | "mcp" }): SwarmMessage {
    const sw = this.getSwarm(params.swarm_id);
    this.assertOpen(sw);
    const sender = this.identifyParticipant(sw, params.from);
    const origin = opts?.origin ?? "runtime";
    if (origin === "mcp") this.assertExternalSender(sw, sender, params.from);
    if (parseBroadcastAddress(params.to)) {
      throw new Error(
        `"${params.to}" is an explicit broadcast address; use broadcastToTeam (the swarm_message tool fans it out automatically).`
      );
    }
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

    const senderProvenance: SenderProvenance =
      origin === "mcp" ? (sender.tier === "user" ? "user" : "host_asserted") : "runtime";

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
      sender_provenance: senderProvenance,
    };

    sw.blackboard.messages.push(msg);
    sw.updated_at = nowIso();
    this.emit(sw, "message_sent", { message_id: msg.message_id, from: msg.from, to: msg.to, channel, sender_provenance: senderProvenance });
    this.checkpoint(sw);
    return msg;
  }

  /**
   * Explicit scoped team broadcast (`to: "team:<id>:all"`): fans out into ONE
   * direct message per recipient (the team's lead plus every specialist),
   * each with its own message_id and independent consumption receipt. Plain
   * `team:<id>` remains a lead-only address. Authority mirrors direct routing:
   * orchestrator/user may broadcast to any team, a lead only to its own team,
   * specialists never. External (MCP) senders pass the same provenance
   * boundary as direct messages.
   */
  broadcastToTeam(params: {
    swarm_id: string;
    from: string;
    to: string;
    body: string;
    subject?: string;
  }, opts?: { origin?: "runtime" | "mcp" }): { broadcast_id: string; team_id: string; messages: SwarmMessage[] } {
    const sw = this.getSwarm(params.swarm_id);
    this.assertOpen(sw);
    const teamId = parseBroadcastAddress(params.to);
    if (!teamId) {
      throw new Error(`broadcastToTeam requires the explicit broadcast address "team:<id>:all", got "${params.to}".`);
    }
    const team = sw.teams[teamId];
    if (!team) throw new Error(`Unknown team "${teamId}" in swarm "${sw.swarm_id}".`);
    const sender = this.identifyParticipant(sw, params.from);
    const origin = opts?.origin ?? "runtime";
    if (origin === "mcp") this.assertExternalSender(sw, sender, params.from);

    if (sender.tier === "specialist") {
      throw new Error(
        `Messaging rule violation: specialist "${params.from}" cannot broadcast; message your own lead ("lead") instead.`
      );
    }
    if (sender.tier === "team_lead" && sender.team_id !== teamId) {
      throw new Error(
        `Messaging rule violation: lead "${params.from}" cannot broadcast to team "${teamId}"; leads may only broadcast to their own team ("${sender.team_id}"). Escalate through the orchestrator.`
      );
    }

    const recipients: AgentInstance[] = [...(team.lead ? [team.lead] : []), ...team.specialists];
    if (recipients.length === 0) {
      throw new Error(`Team "${teamId}" has no spawned agents to receive a broadcast.`);
    }

    const broadcastId = shortId("bcast");
    const safeBody = redactSecrets(params.body);
    const channel: SwarmMessage["channel"] = sender.tier === "team_lead" ? "intra_team" : "lead_orchestrator";
    const senderProvenance: SenderProvenance =
      origin === "mcp" ? (sender.tier === "user" ? "user" : "host_asserted") : "runtime";
    const timestamp = nowIso();

    const messages: SwarmMessage[] = recipients.map((agent) => ({
      message_id: shortId("msg"),
      swarm_id: sw.swarm_id,
      from: params.from,
      from_tier: sender.tier,
      from_team: sender.team_id,
      to: agent.agent_id,
      to_tier: agent.tier,
      to_team: teamId,
      channel,
      subject: params.subject,
      body: safeBody,
      timestamp,
      sender_provenance: senderProvenance,
      broadcast_id: broadcastId,
      broadcast_team: teamId,
    }));

    for (const msg of messages) {
      sw.blackboard.messages.push(msg);
      this.emit(sw, "message_sent", {
        message_id: msg.message_id,
        from: msg.from,
        to: msg.to,
        channel,
        sender_provenance: senderProvenance,
        broadcast_id: broadcastId,
      });
    }
    this.emit(sw, "team_broadcast", { broadcast_id: broadcastId, team_id: teamId, from: params.from, recipients: messages.length });
    sw.updated_at = nowIso();
    this.checkpoint(sw);
    return { broadcast_id: broadcastId, team_id: teamId, messages };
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
    this.assertManualMutation(sw.swarm_id);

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
    gate_results?: GateResult[];
    handoff_notes?: Record<string, string>;
  }): FinalDeliverable {
    this.assertManualMutation(params.swarm_id);
    if (this.getSwarm(params.swarm_id).git_output) throw Error("Use checkAndMerge for Git output.");
    return this.completeMerge(params);
  }

  /** swarm_merge: run the plan's gate checks, then merge against that evidence. */
  async checkAndMerge(params: Parameters<SwarmCoordinator["mergeSwarm"]>[0]): Promise<FinalDeliverable> {
    const sw = this.getSwarm(params.swarm_id);
    if (sw.final?.status === "delivered" && sw.git_output && sw.final.pull_request?.problem) {
      const runtime = this.executionFor(sw);
      if (!runtime || !sw.execution?.pull_request) throw Error("Resume with the original execution settings to retry.");
      this.assertWorkspaceFree(sw.execution.workspace, sw.swarm_id);
      return runtime.workspace(sw.execution.workspace).exclusive(async () => {
        if (sw.final!.pull_request?.problem) {
          if (sw.checkpoint_path) this.assertCheckpointOwnership(sw.checkpoint_path);
          await publishBranch(runtime, sw, sw.final!, () => this.checkpoint(sw), { retry: true });
          this.checkpoint(sw);
        }
        return sw.final!;
      });
    }
    this.assertManualMutation(params.swarm_id);
    // Reject a malformed batch before spending time on commands.
    indexGateResults(this.getSwarm(params.swarm_id).blackboard.plan?.gates ?? [], params.gate_results);
    // One attempt at a time: each merge uses the evidence it collected itself.
    const attempt = (this.merges.get(params.swarm_id) ?? Promise.resolve()).then(async () => {
      this.assertManualMutation(params.swarm_id);
      await this.runGateChecks(params.swarm_id);
      this.assertManualMutation(params.swarm_id);
      return this.finishDelivery(params);
    });
    const settled = attempt.catch(() => undefined);
    this.merges.set(params.swarm_id, settled);
    void settled.then(() => {
      if (this.merges.get(params.swarm_id) === settled) this.merges.delete(params.swarm_id);
    });
    return attempt;
  }

  private modelsUsed(sw: SwarmRecord): FinalDeliverable["models_used"] {
    const models: FinalDeliverable["models_used"] = {};
    for (const log of sw.call_logs) {
      models[log.alias] ??= { provider: log.provider, model_used: log.model_used, calls: 0 };
      models[log.alias].calls++;
    }
    return models;
  }

  /** A provider admitted before cancellation still incurs a charge. Its output
   * cannot reopen the task or change the terminal evidence. */
  private reconcileLateUsage(sw: SwarmRecord): void {
    if (!sw.final) return;
    sw.final.usage = this.getBudget(sw.swarm_id);
    sw.final.models_used = this.modelsUsed(sw);
    this.checkpoint(sw);
  }

  private assertIdle(sw: SwarmRecord): void {
    if (this.pumps.has(sw.swarm_id) || Object.values(sw.tasks).some(t => this.merging.has(t) || t.pending_merge || t.status === "queued" || t.status === "running")) {
      throw new Error("Cannot finalize while tasks are queued or running. Await execution or use swarm_run_queued first.");
    }
  }

  private async finishDelivery(params: Parameters<SwarmCoordinator["mergeSwarm"]>[0], draft?: Draft) {
    const sw = this.getSwarm(params.swarm_id);
    if (!sw.git_output) return this.completeMerge(params);
    this.assertExecutionAuthorized(sw);
    return this.reviewWorkspace(sw)!.exclusive(async () => {
      const final = this.completeMerge(params);
      await publishBranch(this.executionFor(sw)!, sw, final, () => this.checkpoint(sw), { draft });
      this.checkpoint(sw);
      return final;
    });
  }

  private completeMerge(params: Parameters<SwarmCoordinator["mergeSwarm"]>[0]): FinalDeliverable {
    const sw = this.getSwarm(params.swarm_id);
    this.assertOpen(sw);
    this.assertIdle(sw);
    const final = this.integrate(sw, params, true);
    if (sw.git_output) final.pull_request = { branch: sw.git_output.branch, base: sw.git_output.base, problem: "Branch creation pending. Retry swarm_merge." };
    sw.final = final;
    this.finishCopies(sw);
    sw.phase = "DELIVER";
    this.toolStops.delete(sw.swarm_id);
    sw.updated_at = nowIso();
    for (const g of final.gate_results) {
      if (g.passed) this.emit(sw, "gate_passed", { gate_id: g.gate_id });
    }
    this.emit(sw, "swarm_delivered", { teams: final.team_deliverables.length, issues: final.known_issues.length });
    this.checkpoint(sw);
    return final;
  }

  /**
   * Build the integrated deliverable. When `enforce` is true (swarm_merge),
   * delivery is blocked unless there is at least one accepted artifact, every
   * required team is complete, and every mandatory gate passes (human-signoff
   * gates require an explicit passing gate_results entry). Only accepted tasks
   * contribute artifacts; awaiting_review work is never merged.
   */
  private integrate(
    sw: SwarmRecord,
    params: {
      summary?: string;
      gate_results?: GateResult[];
      handoff_notes?: Record<string, string>;
    },
    enforce: boolean
  ): FinalDeliverable {
    const plan = sw.blackboard.plan;
    if (!plan) throw new Error("Cannot merge swarm without a plan.");
    const unreviewed = enforce && reviewProblem(sw);
    if (unreviewed) throw new Error(unreviewed);
    const batch = indexGateResults(plan.gates, params.gate_results);
    // Only negative decisions persist. A previous approval cannot supply
    // missing human or strict evidence on a subsequent merge attempt.
    const evidence = new Map(indexGateResults(plan.gates, sw.failed_gate_results));
    for (const [id, result] of batch) evidence.set(id, result);
    sw.failed_gate_results = Array.from(evidence.values())
      .filter(result => !result.passed)
      .map(({ gate_id, passed, notes }) => ({ gate_id, passed, notes }));

    sw.phase = "INTEGRATE";
    // Older checkpoints could specify incomplete, duplicated or unknown IDs.
    // Use the order only for presentation, never as a list of required work.
    const planned = new Set(plan.teams.map((t) => t.team_id));
    const order = [...new Set([...(plan.integration_order ?? []).filter((id) => planned.has(id)), ...planned])];
    const ranks = new Map(order.map((id, index) => [id, index]));
    const teamDeliverables: TeamDeliverable[] = [];
    const knownIssues: string[] = sw.blackboard.issues
      .filter((i) => i.status === "open")
      .map((i) => `[${i.severity}] ${i.source}: ${i.summary}`);
    // Autonomous runs return their combined review separately.
    if (sw.change_review) {
      const { minor, minor_count, omitted } = reviewReport(sw.change_review);
      knownIssues.push(...minor.map(f => `[minor] ${REVIEW_ISSUE}${f.file} line ${f.line}: ${f.claim}`));
      if (minor_count > minor.length) knownIssues.push(`[minor] ${REVIEW_ISSUE}${minor_count - minor.length} more minor findings.`);
      if (omitted) knownIssues.push(`[warning] ${REVIEW_ISSUE}${omitted} coverage gaps. See change_review in swarm_status.`);
    }

    let totalAccepted = 0;
    const incompleteRequired: string[] = [];

    const byTeam = new Map<string, TaskRecord[]>();
    for (const task of Object.values(sw.tasks)) {
      const tasks = byTeam.get(task.team_id) ?? [];
      tasks.push(task);
      byTeam.set(task.team_id, tasks);
    }
    for (const { team_id: teamId, optional } of plan.teams) {
      const team = sw.teams[teamId];
      if (!team) {
        if (!optional) incompleteRequired.push(teamId);
        continue;
      }
      const tasks = byTeam.get(teamId) ?? [];
      const accepted = tasks.filter((t) => t.status === "accepted");
      const requiredTasks = tasks.filter((t) => !t.spec.optional);
      const requiredAccepted = requiredTasks.filter((t) => t.status === "accepted");
      totalAccepted += accepted.length;

      const teamComplete = accepted.length > 0 && requiredAccepted.length === requiredTasks.length;
      if (!optional && !teamComplete) {
        incompleteRequired.push(team.team_id);
      }

      const compliance: TeamDeliverable["contract_compliance"] = {};
      for (const c of Object.values(sw.blackboard.contracts)) {
        if (c.from_team === teamId) {
          compliance[c.contract_id] = {
            compliant: teamComplete,
            notes: accepted.length > 0 ? `${accepted.length} accepted artifact(s) submitted` : "No accepted artifacts submitted yet",
          };
        }
      }

      const notAccepted = tasks.filter((t) => t.status !== "accepted");
      const td: TeamDeliverable = {
        team_id: teamId,
        summary: `${team.name}: ${accepted.length}/${tasks.length} task(s) accepted.`,
        artifacts: accepted.filter(t => {
          const replacement = changeReviewOf(sw)?.replacements[t.task_id];
          return !replacement || sw.tasks[replacement]?.status !== "accepted";
        }).map((t) => ({
          task_id: t.task_id,
          role_id: t.specialist_role,
          objective: t.spec.objective,
          deliverable: sw.artifacts?.[t.task_id]?.deliverable ?? t.envelope?.deliverable ?? null,
          produced_by: t.produced_by,
        })),
        contract_compliance: compliance,
        known_issues: notAccepted.map((t) => `Task ${t.task_id} (${t.specialist_role}) status=${t.status}`),
        handoff_notes: params.handoff_notes?.[teamId] ?? `Merged in integration order.`,
        submitted_at: nowIso(),
      };

      team.deliverable = td;
      if (teamComplete) team.status = "completed";
      teamDeliverables.push(td);
    }

    teamDeliverables.sort((a, b) => ranks.get(a.team_id)! - ranks.get(b.team_id)!);

    const modelsUsed = this.modelsUsed(sw);

    // On the enforced merge path, non-human gates without explicit evidence may
    // auto-pass against open issues. On the partial-termination path they must
    // NOT: a terminated run's deliverable may never show a gate as passed
    // without recorded evidence (failed or missing gates stay failed).
    const gateEval = this.evaluateGates(sw, plan, evidence, knownIssues, enforce);

    if (enforce) {
      const problems: string[] = [];
      if (totalAccepted === 0) {
        problems.push("No accepted deliverables: refusing to merge an empty swarm.");
      }
      if (incompleteRequired.length > 0) {
        problems.push(`Required team(s) not complete: ${incompleteRequired.join(", ")}. Every non-optional task must be accepted.`);
      }
      problems.push(...trustProblems(sw.config.minimum_gate_trust, plan.gates, gateEval.results));
      problems.push(...gateEval.failures);
      if (problems.length > 0) {
        sw.phase = "FINAL_GATE";
        for (const r of gateEval.results) {
          if (!r.passed) this.emit(sw, "gate_failed", { gate_id: r.gate_id, notes: r.notes });
        }
        this.emit(sw, "merge_blocked", { problems });
        this.checkpoint(sw);
        throw new Error(`swarm_merge blocked (${problems.length} issue(s)):\n- ${problems.join("\n- ")}`);
      }
    }

    sw.phase = "FINAL_GATE";
    return {
      swarm_id: sw.swarm_id,
      request: sw.request,
      domain: plan.domain,
      complexity: plan.complexity,
      status: "delivered",
      summary: params.summary ?? `Integrated ${teamDeliverables.length} team deliverable(s) for "${sw.request}".`,
      integration_order: order,
      team_deliverables: teamDeliverables,
      gate_results: gateEval.results,
      known_issues: knownIssues,
      usage: this.getBudget(sw.swarm_id),
      models_used: modelsUsed,
      created_at: nowIso(),
    };
  }

  private evaluateGates(
    sw: SwarmRecord,
    plan: SwarmPlan,
    provided: ReturnType<typeof indexGateResults>,
    knownIssues: string[],
    autoPassAbsent = true
  ): { results: GateResult[]; failures: string[] } {
    const results: GateResult[] = [];
    const asserted = this.isAutonomousSwarm(sw) ? "model_asserted" as const : "host_asserted" as const;
    const failures: string[] = [];
    const hasBlockingIssues = knownIssues.some((i) => i.startsWith("[blocker]") || i.startsWith("[error]"));

    for (const g of plan.gates) {
      const explicit = provided.get(g.gate_id);
      if (g.requires_human && secured(sw)) {
        const approver = verified(sw, g, explicit);
        const evidence = g.check ? freshEvidence(sw, g) : undefined;
        const passed = !!approver && !!explicit?.passed && (!g.check || !!evidence?.passed);
        const approval_request = !approver && autoPassAbsent ? requestApproval(sw, g) : undefined;
        const notes = !approver ? `Signed decision required. Run building-blocks approve "${approval_request ?? "<request file>"}".`
          : !explicit?.passed ? "Rejected by approver." : g.check ? describeEvidence(evidence) : "Signed approval.";
        results.push({ gate_id: g.gate_id, passed, notes, evidence, approval_request,
          trust: approver ? "human_verified" : "none", approver, signed_decision: approver && explicit?.signed_decision });
        if (!passed) failures.push(`Gate "${g.gate_id}" not passed: ${notes}`);
        continue;
      }
      if (g.rubric) {
        const result: GateResult = explicit?.scores ? scoreRubric(g, explicit.scores, asserted)
          : { gate_id: g.gate_id, passed: false, trust: asserted, notes: explicit?.notes ?? "Missing rubric scores." };
        if (asserted === "model_asserted" && explicit?.judge_alias) result.judge_alias = explicit.judge_alias;
        if (explicit?.passed === false) result.passed = false;
        results.push(result);
        if (!result.passed) failures.push(`Gate "${g.gate_id}" not passed: ${result.notes}`);
        continue;
      }
      let passed: boolean;
      let notes: string;
      let trust: GateResult["trust"] = "none";
      const evidence = g.check ? freshEvidence(sw, g) : undefined;
      if (explicit) trust = g.requires_human ? "human_asserted" : asserted;
      if (g.check && !(evidence?.passed && (explicit?.passed ?? !g.requires_human))) {
        // The check must pass. An explicit rejection or a missing human
        // decision still fails the gate, but no claim can rescue it.
        passed = false;
        if (evidence?.passed) {
          notes = explicit ? explicit.notes ?? "Explicitly failed via gate_results." : "The check passed. requires_human: waiting for an explicit decision.";
        } else {
          notes = describeEvidence(evidence);
          trust = evidence ? "executable" : "none";
        }
      } else if (g.check) {
        passed = true;
        notes = describeEvidence(evidence);
        trust = "executable";
      } else if (explicit) {
        // An explicit gate_results entry is the human/host sign-off channel,
        // and the only way to satisfy a requires_human gate.
        passed = explicit.passed === true;
        notes = explicit.notes ?? (passed ? "Explicitly passed via gate_results." : "Explicitly failed via gate_results.");
      } else if (g.requires_human) {
        passed = false;
        notes = "requires_human: must be explicitly confirmed with a passing gate_results entry (human sign-off).";
      } else if (autoPassAbsent && (sw.limits.require_gate_evidence || this.isAutonomousSwarm(sw))) {
        passed = false;
        notes = "Explicit passing gate_results required by require_gate_evidence.";
      } else if (autoPassAbsent) {
        passed = !hasBlockingIssues;
        trust = "issue_scan";
        notes = passed ? "Nobody checked this gate. It passed because no serious issue is open. Send gate_results to record a real check."
          : "Nobody checked this gate, and a serious issue is open. Resolve it, or send gate_results to record a real check.";
      } else {
        passed = false;
        notes = "No gate evidence recorded before termination; gate is not passed.";
      }
      results.push({ gate_id: g.gate_id, passed, notes, trust, ...(evidence ? { evidence } : {}) });
      if (!passed) failures.push(`Gate "${g.gate_id}" not passed: ${notes}`);
    }

    return { results, failures };
  }

  terminateSwarm(
    swarmId: string,
    reason = "Terminated by caller",
    opts?: { gate_results?: GateResult[] }
  ): FinalDeliverable {
    this.assertManualMutation(swarmId);
    this.assertIdle(this.getSwarm(swarmId));
    return this.completeTermination(swarmId, reason, opts);
  }

  private completeTermination(swarmId: string, reason: string, opts?: Parameters<SwarmCoordinator["terminateSwarm"]>[2]): FinalDeliverable {
    const sw = this.getSwarm(swarmId);
    this.assertOpen(sw);
    // Only an autonomous cancellation may reach here with unsettled work.
    // Close it now, retaining just the eventual provider accounting.
    for (const task of Object.values(sw.tasks)) {
      if (task.status !== "queued" && task.status !== "running") continue;
      const running = task.status === "running";
      task.error = { code: "unknown", message: "Swarm terminated before task completion.", retryable: false };
      task.completed_at = nowIso();
      this.transition(sw, task, "failed");
      if (running) assignedSpecialist(sw.teams[task.team_id], task).status = "idle";
      this.settleCompletion(sw, task.task_id);
    }
    const partial = sw.blackboard.plan
      ? this.integrate(sw, { summary: `Partial results on termination: ${reason}`, gate_results: opts?.gate_results }, false)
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
    if (sw.git_output) partial.pull_request = { branch: sw.git_output.branch, base: sw.git_output.base, problem: "Partial delivery cannot create a branch." };
    sw.final = partial;
    this.finishCopies(sw);
    if (sw.config.partial_delivery) {
      const report = deliveryState(sw).partial_delivery;
      const verified = new Set(report?.teams.map(t => t.team_id));
      Object.assign(partial, { delivered: false, partial: verified.size > 0, missing_teams: report?.missing ?? [] });
      partial.team_deliverables = partial.team_deliverables.filter(t => verified.has(t.team_id));
      for (const team of Object.values(sw.teams)) if (!verified.has(team.team_id)) delete team.deliverable;
    }
    sw.phase = "TERMINATED";
    this.toolStops.get(sw.swarm_id)?.abort();
    this.toolStops.delete(sw.swarm_id);
    sw.updated_at = nowIso();
    this.emit(sw, "swarm_terminated", { reason });
    this.checkpoint(sw);
    return partial;
  }

  /** Absolute event offsets remain valid when new events arrive between polls. */
  eventPage(swarmId: string, cursor: number, limit: number, eventType?: string) {
    const log = this.getSwarm(swarmId).events;
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > log.length ||
        !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("Invalid event cursor or page size");
    }
    const events = [];
    while (cursor < log.length) {
      const event = log[cursor];
      if (!eventType || event.type === eventType) {
        if (events.length === limit) break;
        events.push(event);
      }
      cursor++;
    }
    return { events, next_cursor: cursor, has_more: cursor < log.length };
  }

  getStatus(swarmId: string): Record<string, unknown> {
    const sw = this.getSwarm(swarmId);
    const tracker = this.budgets.get(swarmId)!;
    const delivery = deliveryState(sw);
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
      // Counts only. The review_recorded events hold the details.
      reviews: {
        total: tasks.reduce((n, t) => n + t.reviews.length, 0),
        independent: tasks.reduce((n, t) => n + t.reviews.filter(r => r.independent).length, 0),
        different_family: tasks.reduce((n, t) => n + t.reviews.filter(r => r.different_family).length, 0),
      },
      ...(sw.change_review && { change_review: { ...pickReview(reviewReport(sw.change_review)), open: sw.change_review.open?.length ?? 0, problem: reviewProblem(sw) ?? null } }),
      open_issues: sw.blackboard.issues.filter((i) => i.status === "open"),
      // The body can be long and doesn't change, so polling leaves it out.
      ...(sw.final?.pull_request && { pull_request: withoutBody(sw.final.pull_request) }),
      delivered: delivery.delivered,
      partial: delivery.partial,
      partial_delivery: delivery.partial_delivery && {
        teams: delivery.partial_delivery.teams.map(t => ({ team_id: t.team_id, tasks: t.artifacts.length })),
        missing: delivery.partial_delivery.missing,
      },
      decision_retries: getAutonomyState(sw)?.decision_retries ?? 0,
      review_policy: reviewPolicy(sw.config.review_policy),
      minimum_gate_trust: sw.config.minimum_gate_trust,
      failure_reason: getAutonomyState(sw)?.failure_reason ?? null,
      checkpoint_path: sw.checkpoint_path ? checkpointName(sw.checkpoint_path) : null,
      budget: this.getBudget(swarmId),
      budget_mode: sw.config.budgets?.conservative === true ? "conservative" : "default",
      budget_reserved: tracker.getReserved(),
      budget_exposure: tracker.getExposure(),
      budget_overspend: tracker.getOverspend(),
      fallbacks_taken: sw.events.filter((e) => e.type === "fallback_taken").map((e) => e.payload),
      contracts_count: Object.keys(sw.blackboard.contracts).length,
      messages_count: sw.blackboard.messages.length,
      mailbox_pending: sw.blackboard.messages.filter((m) => !m.consumed_by).length,
      ...(sw.execution ? { execution: { workspace: sw.execution.workspace, ...(sw.execution.isolation ? { isolation: sw.execution.isolation } : {}), authorized: !this.executionLocked(sw), tool_calls: sw.tool_log?.length ?? 0, gate_evidence: sw.gate_evidence ?? {} } } : {}),
      artifacts_count: Object.keys(sw.artifacts ?? {}).length,
      updated_at: sw.updated_at,
    };
  }

  // ---------------------------------------------------------------------------
  // Durable checkpoints & validated restart recovery
  // ---------------------------------------------------------------------------

  /**
   * Integration contract: load, validate, and recover a swarm from a checkpoint.
   * Ownership is single-process and local-only: a live foreign owner's lock
   * (initializer or resumer) rejects the resume before any read or mutation; a
   * same-process re-resume (fresh server handoff) takes over; a dead owner's
   * stale lock is reclaimed. The checkpoint is read and validated only AFTER
   * the lock is held, so recovery never acts on bytes read before ownership.
   * Failed validation releases the lock and leaves the prior checkpoint
   * untouched. Orphaned temp writes from crashed writers of this checkpoint
   * are swept after the lock is held. This is not a distributed lock.
   */
  async resumeSwarm(checkpointPath: string, opts?: { execution?: ExecutionInput; review_policy?: SwarmConfig["review_policy"]; minimum_gate_trust?: SwarmConfig["minimum_gate_trust"] }): Promise<SwarmRecord> {
    const safePath = resolveSafeCheckpointPath(checkpointPath);
    const previousLock = heldCheckpointLock(safePath);
    let token: string;
    try {
      token = acquireCheckpointLock(safePath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`Cannot read checkpoint "${safePath}": ${(e as Error).message}`);
      }
      throw e;
    }
    let sw: SwarmRecord;
    try {
      sw = this.validateCheckpoint(readCheckpoint(safePath), safePath);
      if (!secured(sw)) {
        // Without keys nothing here can confirm a signature.
        for (const r of [...(sw.final?.gate_results ?? []), ...(getAutonomyState(sw)?.last_gate_results ?? [])]) {
          if (r.trust === "human_verified") Object.assign(r, { trust: "human_asserted", approver: undefined });
        }
      } else {
        const state = getAutonomyState(sw);
        const gates = sw.blackboard.plan?.gates ?? [];
        const final = indexGateResults(gates, sw.final?.gate_results);
        const prior = indexGateResults(gates, state?.last_gate_results);
        for (const gate of gates.filter(g => g.requires_human)) {
          const id = gate.gate_id;
          if (state && !verified(sw, gate, state.human_gates[id])) delete state.human_gates[id];
          const required = sw.final?.status === "delivered" || (sw.config.partial_delivery &&
            sw.final?.team_deliverables.some(team => !gate.teams || gate.teams.includes(team.team_id)));
          if (required && !final.get(id)?.passed) throw Error("Missing signed approval.");
          for (const r of [final.get(id), prior.get(id)]) {
            if (!r) continue;
            const approver = verified(sw, gate, r);
            if (!approver && r.passed && sw.final) throw Error("Invalid or expired signed approval in checkpoint.");
            if (!approver) {
              Object.assign(r, { passed: false, trust: "none", approver: undefined, signed_decision: undefined });
              continue;
            }
            const evidence = gate.check ? freshEvidence(sw, gate) : undefined;
            if (gate.check && r.passed && !evidence?.passed) throw Error("Missing approved check evidence.");
            Object.assign(r, { approver, trust: "human_verified", evidence });
          }
        }
        if (gates.some(g => g.requires_human)) {
          for (const team of sw.final?.team_deliverables ?? []) {
            for (const a of team.artifacts) {
              const task = sw.tasks[a.task_id];
              if (task?.status !== "accepted" || task.team_id !== team.team_id || a.objective !== task.spec.objective ||
                  a.role_id !== task.specialist_role ||
                  canonical(a.deliverable) !== canonical(sw.artifacts?.[a.task_id]?.deliverable ?? task.envelope?.deliverable)) {
                throw Error("Final artifact differs from approved work.");
              }
            }
          }
        }
      }
      // A caller that relies on the policy names it on every resume, so an
      // edited or missing policy in the file can't weaken it unnoticed.
      const saved = reviewPolicy(sw.config.review_policy), given = reviewPolicy(opts?.review_policy);
      if (saved !== given) throw new Error(`review_policy does not match the checkpoint. It has ${saved}, resume was given ${given}. Pass the policy the run started with.`);
      for (const task of Object.values(sw.tasks)) verifyAcceptedReview(sw.config, task);
      const policy = sw.config.minimum_gate_trust;
      if (policy !== opts?.minimum_gate_trust) {
        throw new Error(`minimum_gate_trust does not match the checkpoint. It has ${policy ?? "none"}, resume was given ${opts?.minimum_gate_trust ?? "none"}. Pass the policy the run started with.`);
      }
      if (policy && sw.blackboard.plan) {
        const problems = trustProblems(policy, sw.blackboard.plan.gates, sw.final?.status === "delivered" ? sw.final.gate_results : undefined);
        if (problems.length) throw new Error(problems.join(" "));
      }
      for (const entry of Object.values(sw.config.models)) {
        const denied = this.adapters.destinationError(entry);
        if (denied) throw new Error(denied);
        trackSecretEnvVar(entry.api_key_env);
      }
      // Its loop would go on making decisions against the replaced record.
      if (Object.values(this.swarms.get(sw.swarm_id)?.tasks ?? {}).some(t => this.merging.has(t)))
        throw Error("Wait for the current workspace merge to finish before resuming.");
      if (this.autonomousOwners.has(sw.swarm_id) || this.activeRuns.has(sw.swarm_id)) {
        throw new Error("This swarm has an autonomous run in progress on this server. Wait for it or cancel its job before resuming.");
      }
      if (opts?.execution) {
        if (sw.final && !sw.final.pull_request?.problem) throw new Error("This swarm is already final, so it can't use a workspace.");
        this.reauthorizeExecution(sw, opts.execution);
      }
    } catch (e) {
      // A rejected resume leaves neither state nor lock behind, and never
      // mutates the prior checkpoint. A swarm already open in this process gets
      // its lock back and can go on saving.
      abandonCheckpointLock(safePath, token, previousLock);
      throw e;
    }
    this.checkpointTokens.set(safePath, token);
    cleanupOrphanCheckpointTemps(safePath);
    // Tracker options are persisted in config.budgets; reconstruct the same
    // admission mode (conservative or default) the run had before the restart.
    const budget = new BudgetTracker(budgetTrackerOptionsFromConfig(sw.config.budgets));
    this.restoreBudget(sw, budget);
    this.reconcileRecovered(sw);

    if (opts?.execution) this.executionGrants.add(sw.swarm_id);
    else this.executionGrants.delete(sw.swarm_id);
    this.finished.delete(sw.swarm_id);
    this.swarms.set(sw.swarm_id, sw);
    this.budgets.set(sw.swarm_id, budget);
    this.pumps.delete(sw.swarm_id);
    // Release callers still waiting on the replaced record.
    for (const waiting of this.completions.get(sw.swarm_id)?.values() ?? []) waiting.resolve();
    this.completions.delete(sw.swarm_id);
    this.toolStops.get(sw.swarm_id)?.abort();
    this.toolStops.delete(sw.swarm_id);
    // Files may have changed while the swarm was closed. Checks run again.
    if (sw.execution && !sw.final) {
      sw.gate_evidence = {};
      delete sw.change_review?.basis;
    }
    sw.checkpoint_path = safePath;
    sw.recovered_at = nowIso();
    sw.updated_at = nowIso();
    if (!sw.final) this.refreshDisclosure(sw);
    this.emit(sw, "swarm_recovered", {
      swarm_id: sw.swarm_id,
      tasks: Object.keys(sw.tasks).length,
      accepted: Object.values(sw.tasks).filter((t) => t.status === "accepted").length,
      restored_tokens: budget.snapshot(sw.config).total_tokens,
    });
    if (opts?.execution && sw.execution?.isolation === "task") {
      for (const task of Object.values(sw.tasks)) {
        if (task.retired_copy && task.retired_copy !== task.copy_id) {
          await discard(this.execution!, sw, task, task.retired_copy).catch(() => undefined);
          delete task.retired_copy;
        }
        if (task.pending_merge) {
          if (!task.copy_id || sw.final || task.reviews.at(-1)?.verdict !== "accept") throw Error("Invalid pending merge.");
          await this.reviewTask({ swarm_id: sw.swarm_id, task_id: task.task_id, verdict: "accept" });
        } else if (task.copy_id && (sw.final || task.status === "accepted" || task.status === "rejected" || isInterruptedTask(task))) {
          await this.releaseCopy(sw, task);
        }
      }
    }
    this.checkpoint(sw);
    return sw;
  }

  private validateCheckpoint(parsed: unknown, sourcePath: string): SwarmRecord {
    if (!parsed || typeof parsed !== "object") {
      throw new Error(`Checkpoint "${sourcePath}" is not a swarm record object.`);
    }
    const rec = parsed as Partial<SwarmRecord>;
    const required: Array<[string, unknown]> = [
      ["swarm_id", rec.swarm_id],
      ["request", rec.request],
      ["config", rec.config],
      ["limits", rec.limits],
      ["classification", rec.classification],
      ["teams", rec.teams],
      ["tasks", rec.tasks],
      ["blackboard", rec.blackboard],
    ];
    for (const [name, value] of required) {
      if (value === undefined || value === null) {
        throw new Error(`Checkpoint "${sourcePath}" is missing required field "${name}".`);
      }
    }
    if (typeof rec.swarm_id !== "string" || typeof rec.config !== "object" || typeof rec.teams !== "object" || typeof rec.tasks !== "object") {
      throw new Error(`Checkpoint "${sourcePath}" has malformed core fields.`);
    }
    try {
      budgetTrackerOptionsFromConfig(rec.config.budgets);
    } catch (e) {
      throw new Error(`Checkpoint "${sourcePath}" has invalid budget options: ${(e as Error).message}`);
    }
    if (typeof rec.schema_version === "number" && rec.schema_version > CHECKPOINT_SCHEMA_VERSION) {
      throw new Error(
        `Checkpoint "${sourcePath}" uses schema_version ${rec.schema_version}, newer than supported ${CHECKPOINT_SCHEMA_VERSION}.`
      );
    }
    const problems = [...limitErrors(rec.limits), ...limitErrors(rec.config.limits)];
    for (const model of Object.values(rec.config.models ?? {})) problems.push(...limitErrors(model.limits, MODEL_CEILINGS));
    if (problems.length) throw new Error(problems.join(" "));
    checkEmbeddedSchemas(rec.blackboard?.plan);
    checkEmbeddedSchemas(rec.blackboard?.kv?.autonomy);
    const validStatuses = new Set(Object.keys(TASK_TRANSITIONS));
    const tasks = rec.tasks as Record<string, TaskRecord>;
    for (const [key, task] of Object.entries(tasks)) {
      if (!task || typeof task !== "object" || !validStatuses.has(task.status)) {
        throw new Error(`Checkpoint "${sourcePath}" contains a task with an invalid status.`);
      }
      if (task.task_id !== key) {
        throw new Error(`Checkpoint "${sourcePath}" task key "${key}" does not match task_id "${task.task_id ?? "(missing)"}".`);
      }
      if (!task.spec || typeof task.spec !== "object") {
        throw new Error(`Checkpoint "${sourcePath}" task "${key}" is missing its spec.`);
      }
      checkSchemaPatterns(task.spec.output_schema);
      const deps = task.spec.depends_on;
      if (deps === undefined) continue;
      if (!Array.isArray(deps) || deps.some((d) => typeof d !== "string")) {
        throw new Error(`Checkpoint "${sourcePath}" task "${key}" has a malformed depends_on; expected an array of task_id strings.`);
      }
      if (deps.includes(key)) {
        throw new Error(`Checkpoint "${sourcePath}" task "${key}" depends on itself.`);
      }
      for (const depId of deps) {
        if (!Object.hasOwn(tasks, depId)) {
          throw new Error(`Checkpoint "${sourcePath}" task "${key}" depends_on unknown task_id "${depId}".`);
        }
      }
    }
    // Whole-graph cycle check: a persisted cycle would strand every task in it
    // in pending_deps forever, so refuse the checkpoint instead of resuming it.
    const state = new Map<string, 0 | 1>(); // 0 = visiting, 1 = done
    const hasCycle = (id: string): boolean => {
      if (state.get(id) === 1) return false;
      if (state.get(id) === 0) return true;
      state.set(id, 0);
      for (const next of tasks[id]?.spec.depends_on ?? []) {
        if (hasCycle(next)) return true;
      }
      state.set(id, 1);
      return false;
    };
    for (const id of Object.keys(tasks)) {
      if (hasCycle(id)) {
        throw new Error(`Checkpoint "${sourcePath}" contains a dependency cycle involving task "${id}".`);
      }
    }
    const sw = rec as SwarmRecord;
    bindApprovers(sw, this.approvalKeys);
    if (sw.failed_gate_results !== undefined) {
      const failures = indexGateResults(sw.blackboard.plan?.gates ?? [], sw.failed_gate_results);
      if (Array.from(failures.values()).some(result => result.passed)) {
        throw new Error("Checkpoint contains a passing result in failed_gate_results.");
      }
    }
    if (sw.blackboard.plan) {
      const errors = rosterErrors(sw.blackboard.plan);
      if (secured(sw)) {
        const required = this.profiles.get(sw.classification.profile_id)?.acceptance_gates.filter(g => g.requires_human) ?? [];
        errors.push(...missingRequiredGates(sw.blackboard.plan, required, true));
        for (const id of Object.keys(sw.approval_challenges ?? {})) {
          if (!sw.blackboard.plan.gates.some(g => g.gate_id === id && g.requires_human)) {
            errors.push("Checkpoint removed a human gate with an approval request.");
          }
        }
      }
      if (sw.blackboard.plan.gates.some(g => g.rubric)) errors.push(...planIssues(sw.blackboard.plan));
      errors.push(...missingRequiredGates(sw.blackboard.plan, sw.plan_requirements?.gates ?? [], this.isAutonomousSwarm(sw), secured(sw)));
      if (errors.length) throw new Error(`Invalid checkpoint roster: ${errors.join(" ")}`);
    }
    const agents = new Set<string>();
    for (const team of Object.values(sw.teams)) {
      for (const agent of team.specialists) {
        if (agents.has(agent.agent_id)) throw new Error(`Duplicate checkpoint agent_id "${agent.agent_id}".`);
        agents.add(agent.agent_id);
      }
    }
    for (const task of Object.values(tasks)) assignedSpecialist(sw.teams[task.team_id], task);
    validateUpdates(sw);
    sw.schema_version = CHECKPOINT_SCHEMA_VERSION;
    sw.artifacts = sw.artifacts ?? {};
    sw.events = sw.events ?? [];
    sw.call_logs = sw.call_logs ?? [];
    return sw;
  }

  /**
   * Restore budget accounting. Prefers BudgetTracker.restore(snapshot) when the
   * pipeline provides it; otherwise deterministically replays the persisted call
   * logs so totals, per-bucket usage, and threshold flags are reconstructed.
   */
  private restoreBudget(sw: SwarmRecord, budget: BudgetTracker): void {
    const withRestore = budget as BudgetTracker & { restore?: (snapshot: BudgetSnapshot) => void };
    if (sw.budget_snapshot && typeof withRestore.restore === "function") {
      withRestore.restore(sw.budget_snapshot);
      return;
    }
    for (const log of sw.call_logs) {
      budget.record(sw.config, log.alias, log.tier, log.team_id, log.usage, log.error !== null, log.fallback_from !== null);
    }
  }

  /**
   * Reconcile state that was in flight at checkpoint time. Accepted work is never
   * re-executed. A task caught mid-execution ("running") has an unknown outcome,
   * so it is marked failed-interrupted (retryable) rather than automatically
   * re-run, preventing duplicate provider calls and duplicate side effects.
   */
  private reconcileRecovered(sw: SwarmRecord): void {
    sw.artifacts = sw.artifacts ?? {};
    for (const task of Object.values(sw.tasks)) {
      if (task.status === "accepted" && !sw.artifacts[task.task_id]) {
        const version = task.artifact_version ?? 1;
        sw.artifacts[task.task_id] = {
          artifact_id: shortId("art"),
          task_id: task.task_id,
          swarm_id: sw.swarm_id,
          team_id: task.team_id,
          role_id: task.specialist_role,
          version,
          deliverable: task.envelope?.deliverable ?? null,
          produced_by: task.produced_by,
          objective: task.spec.objective,
          accepted_at: task.updated_at,
        };
      }
      if (task.status === "running") {
        task.error = {
          code: "unknown",
          message:
            "Execution interrupted by restart; outcome unknown. Continue with retry_interrupted: true to retry this task with the same task ID, or re-dispatch explicitly.",
          retryable: true,
        };
        task.completed_at = nowIso();
        task.interrupted_at = nowIso();
        this.transition(sw, task, "failed");
        this.addIssue(
          sw,
          "warning",
          task.agent_id,
          `Task ${task.task_id} interrupted by restart`,
          "Marked failed-interrupted; retry requires explicit consent (retry_interrupted: true) and preserves the task ID."
        );
        this.emit(sw, "task_interrupted", { task_id: task.task_id });
      }
    }
    // Reconcile persisted status inconsistencies so a recovered graph neither
    // strands dependents nor spins the scheduler: a queued task whose deps are
    // not accepted goes back to pending_deps, and rejected upstreams re-block
    // their transitive pending chains (checkpoints may predate the blocking).
    for (const task of Object.values(sw.tasks)) {
      if (task.status === "queued" && !this.depsMet(sw, task)) {
        this.transition(sw, task, "pending_deps");
      }
    }
    for (const task of Object.values(sw.tasks)) {
      if (task.status === "rejected") this.blockDependents(sw, task.task_id);
    }
    for (const team of Object.values(sw.teams)) {
      for (const s of team.specialists) {
        if (s.status === "working") s.status = "idle";
      }
      if (team.lead?.status === "working") team.lead.status = "idle";
    }
    if (sw.orchestrator?.status === "working") sw.orchestrator.status = "idle";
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
    if (!found) throw new InvalidDecision(`Unknown participant "${id}" in swarm "${sw.swarm_id}".`);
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

  /** What the agents of a swarm are doing right now. Only the viewer uses it. */
  activities(swarmId: string): Activities | undefined {
    const sw = this.swarms.get(swarmId);
    return sw && this.activity.get(sw);
  }

  /** Tied to the record, so a call that outlives a resume can't touch the swarm that replaced it. */
  private acting(sw: SwarmRecord, agentId: string): PipelineCallbacks["onActivity"] {
    return state => this.act(sw, agentId, state && { state });
  }

  private act(sw: SwarmRecord, agentId: string, now?: Omit<Activity, "since">): void {
    // Without a viewer there is nobody to tell.
    if (!this.onChange || this.swarms.get(sw.swarm_id) !== sw) return;
    let agents = this.activity.get(sw);
    if (!agents) this.activity.set(sw, agents = new Map());
    if (!now) { if (!agents.delete(agentId)) return; }
    // A call that keeps thinking keeps its start time.
    else if (now.state === "tool" || agents.get(agentId)?.state !== now.state) agents.set(agentId, { ...now, since: nowIso() });
    else return;
    this.onChange(sw.swarm_id);
  }

  private emit(sw: SwarmRecord, type: string, payload: Record<string, unknown>): void {
    sw.events.push({
      event_id: shortId("evt"),
      timestamp: nowIso(),
      swarm_id: sw.swarm_id,
      type,
      payload,
    });
    // Model calls report their start and progress without a checkpoint.
    if (this.swarms.get(sw.swarm_id) === sw) this.onChange?.(sw.swarm_id);
  }

  /**
   * Persist synchronously under the current token, including before dispatch.
   */
  private checkpoint(sw: SwarmRecord): void {
    // A resume replaced this record. Work still finishing on the old one must
    // not save over the resumed state.
    if (this.swarms.get(sw.swarm_id) !== sw) return;
    this.onChange?.(sw.swarm_id);
    if (!sw.checkpoint_path) return this.rememberFinal(sw);
    this.finished.delete(sw.swarm_id);
    const budget = this.budgets.get(sw.swarm_id);
    if (budget) sw.budget_snapshot = budget.snapshot(sw.config);
    sw.schema_version = CHECKPOINT_SCHEMA_VERSION;

    const safePath = resolveSafeCheckpointPath(sw.checkpoint_path);
    this.assertCheckpointOwnership(safePath);
    const dir = path.dirname(safePath);
    fs.mkdirSync(dir, { recursive: true });
    saveCheckpoint(safePath, sw);
    this.rememberFinal(sw);
  }

  /**
   * Single-owner writer guard. A coordinator may write only while it holds the
   * CURRENT ownership token for the checkpoint: after a fresh coordinator
   * takes over (same-pid recovery handoff or stale-lock reclaim), the previous
   * coordinator's late writes must not clobber the new owner's state. Pid
   * alone cannot distinguish the two coordinators, so the token is checked.
   * Intentional same-process recovery is unaffected: a re-acquire re-stamps
   * this coordinator's token.
   */
  private assertCheckpointOwnership(safePath: string): void {
    const expected = this.checkpointTokens.get(safePath);
    const holder = readCheckpointLock(safePath);
    if (expected && holder && holder.pid === process.pid && holder.token === expected) return;
    const reason = !expected
      ? "this coordinator never acquired ownership (use initSwarm or resumeSwarm)"
      : !holder
        ? "the ownership lock is missing"
        : holder.pid !== process.pid
          ? `live process ${holder.pid} on host "${holder.hostname}" owns the lock`
          : "a newer coordinator in this process took over";
    throw new Error(
      `Checkpoint "${safePath}" ownership lost: ${reason}. ` +
        `This coordinator is no longer the single owner; resume the checkpoint again before writing.`
    );
  }
}

/**
 * Explicit scoped broadcast address: "team:<id>:all" fans out to every agent
 * of the team (lead + specialists) as separate direct records. Returns the
 * team_id, or undefined for any other address (plain "team:<id>" stays a
 * lead-only address).
 */
export function parseBroadcastAddress(to: string): string | undefined {
  if (!to.startsWith("team:") || !to.endsWith(":all")) return undefined;
  const teamId = to.slice(5, -4);
  if (!teamId || teamId.includes(":")) return undefined;
  return teamId;
}

export function checkpointBaseDir(): string {
  return path.resolve(
    process.env.BUILDING_BLOCKS_CHECKPOINT_DIR || path.join(process.cwd(), ".building-blocks-checkpoints")
  );
}

/** Name accepted by swarm_resume, without disclosing the server's directory. */
export function checkpointName(safePath: string): string {
  return path.relative(checkpointBaseDir(), safePath).split(path.sep).join("/");
}

/**
 * Name a checkpoint for a run that did not choose one. MCP clients often start
 * servers from an unwritable directory, so probe first: a default must not
 * break a run that would otherwise work.
 */
export function defaultCheckpoint(): { path?: string; warning?: string } {
  const dir = checkpointBaseDir();
  const id = `${new Date().toISOString().replace(/[-:]|\..*/g, "")}-${crypto.randomUUID().slice(0, 8)}`;
  const probe = path.join(dir, `.probe-${id}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(probe, "", { mode: 0o600 });
    fs.rmSync(probe);
    return { path: `auto-${id}.json` };
  } catch (e) {
    return {
      warning: `Automatic checkpoint disabled: the checkpoint directory is not writable (${(e as NodeJS.ErrnoException).code ?? "unknown error"}). ` +
        "Set BUILDING_BLOCKS_CHECKPOINT_DIR to enable restart recovery.",
    };
  }
}

export function resolveSafeCheckpointPath(requestedPath: string): string {
  const baseDir = checkpointBaseDir();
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

function assignedSpecialist(team: SwarmRecord["teams"][string] | undefined, task: TaskRecord): AgentInstance {
  const agent = team?.specialists.find((s) => s.agent_id === task.agent_id);
  if (!agent || agent.role_id !== task.specialist_role) {
    throw new Error(`Task "${task.task_id}" has an invalid agent_id or role for team "${task.team_id}".`);
  }
  return agent;
}

type Settings = Record<string, unknown>;
const isSettings = (value: unknown): value is Settings => typeof value === "object" && value !== null && !Array.isArray(value);

/** The caller's settings over the operator's, group by group, so naming one provider's limit keeps the others. */
function mergeSettings(defaults: object = {}, own: object = {}): Settings {
  const out: Settings = structuredClone(defaults) as Settings;
  for (const [key, value] of Object.entries(own)) {
    if (value === undefined) continue;
    const base = Object.hasOwn(out, key) ? out[key] : undefined;
    Object.defineProperty(out, key, { value: isSettings(base) && isSettings(value) ? mergeSettings(base, value) : value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/**
 * Required gates the plan drops or weakens. Autonomous plans must keep all of
 * them. Manual plans may adapt a profile's ordinary gates, but never one with a
 * check, since that would turn a verified gate back into a claim.
 */
function missingRequiredGates(plan: SwarmPlan, required: AcceptanceGate[], autonomous: boolean, signed = false): string[] {
  return required.filter((gate) => {
    const proposed = plan.gates.find((g) => g.gate_id === gate.gate_id);
    if (proposed?.teams && (!gate.teams || gateScope(gate.teams, plan.teams).some(id => !proposed.teams!.includes(id)))) return true;
    if (!autonomous && !(signed && gate.requires_human) && !gate.check && !gate.rubric && !gate.teams) return false;
    return !proposed || proposed.owner !== gate.owner || proposed.phase !== gate.phase ||
      (gate.requires_human && !proposed.requires_human) ||
      (gate.check && !isDeepStrictEqual(proposed.check, gate.check)) ||
      (gate.rubric && !isDeepStrictEqual(proposed.rubric, gate.rubric)) ||
      !gate.criteria.every((criterion) => proposed.criteria.includes(criterion));
  }).map((gate) => `PLAN must preserve required gate "${gate.gate_id}", with its check and approval requirements.`);
}

function rosterErrors(plan: SwarmPlan): string[] {
  const errors: string[] = [];
  const ids = new Set(plan.teams.map(t => t.team_id));
  for (const gate of plan.gates) {
    if (gate.teams !== undefined && (!Array.isArray(gate.teams) || !gate.teams.length)) {
      errors.push(`Gate "${gate.gate_id}" must name at least one team or omit teams.`);
      continue;
    }
    for (const id of gate.teams ?? []) {
      if (!ids.has(id)) errors.push(`Gate "${gate.gate_id}" references unknown team "${id}".`);
    }
  }
  const firstIds = new Set<string>();
  for (const team of plan.teams) {
    for (const group of team.specialists) {
      const roleError = validateSafeIdentifier(group.role_id, "role_id");
      if (roleError) errors.push(roleError);
      if (!Number.isSafeInteger(group.count) || group.count < 1) errors.push("Specialist count must be a positive integer.");
      // Each group starts at 1, so any collision also collides on its first ID.
      const id = `${team.team_id}_${group.role_id}_1`;
      if (firstIds.has(id)) errors.push(`Duplicate generated agent_id "${id}".`);
      firstIds.add(id);
    }
  }
  return errors;
}

function findTeamTemplate(profile: RoleProfile | undefined, teamId: string) {
  if (!profile) return undefined;
  return [...profile.team_templates, ...profile.cross_cutting_teams].find((t) => t.team_id === teamId);
}
