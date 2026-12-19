import crypto from "node:crypto";
import type {
  AcceptanceGate,
  AgentInstance,
  BudgetSnapshot,
  Complexity,
  FinalDeliverable,
  IssueEntry,
  JSONSchema,
  SwarmPlan,
  SwarmRecord,
  TaskRecord,
  Tier,
} from "../types.js";
import { SwarmAdapterError } from "../types.js";
import type { BudgetTracker } from "../routing/pipeline.js";
import { scalePlanStaffing, type StaffingTargets } from "../profiles/staffing.js";
import { buildModelCatalogText } from "../prompts/assembler.js";
import { redactSecrets } from "../security.js";
import { isInterruptedTask, type SwarmCoordinator } from "./coordinator.js";
import {
  AUTONOMY_KV_KEY,
  AutonomyCallGuard,
  AutonomyLimitError,
  LEAD_REVIEW_SCHEMA,
  LEAD_TASKS_SCHEMA,
  ORCHESTRATOR_INTEGRATION_SCHEMA,
  ORCHESTRATOR_PLAN_SCHEMA,
  boundedDeliverable,
  collectMailWindow,
  collectUpstreamArtifacts,
  freshAutonomyState,
  getAutonomyState,
  getCoordinatorInternals,
  injectDependencyArtifacts,
  mailContext,
  markMailConsumed,
  pendingHumanGates,
  runQueuedTasks,
  saveAutonomyState,
  tierCallCounts,
  type AutonomyState,
  type AutonomyStatus,
  type CoordinatorInternals,
  type LeadReviewDecision,
  type LeadTask,
  type LeadTasksDecision,
  type MailWindow,
  type OrchestratorIntegrationDecision,
  type OrchestratorPlanDecision,
} from "./autonomy-runtime.js";

export type AutonomyInitOptions = Omit<Parameters<SwarmCoordinator["initSwarm"]>[0], "request">;

export interface AutonomyOptions {
  /** New run: the mission. Mutually exclusive with swarm_id. */
  request?: string;
  /** Continue an existing run (e.g. after a human-gate pause or checkpoint resume). */
  swarm_id?: string;
  /** Pass-through swarm_init options (models, bindings, budgets, limits, ...). */
  init?: AutonomyInitOptions;
  profile_hint?: string;
  complexity?: Complexity | "auto";
  staffing?: StaffingTargets;
  /** Reject plans below the profile's minimum staffing floors (default true). */
  strict_staffing?: boolean;
  /** Refuse delivery unless every gate passes and required teams are complete (default true). */
  strict_gates?: boolean;
  max_model_calls?: number;
  max_integration_rounds?: number;
  max_lead_rounds?: number;
  max_rework_rounds?: number;
  /** Human decisions for requires_human gates, applied before continuing. */
  human_gate_results?: Array<{ gate_id: string; passed: boolean; notes?: string }>;
  /**
   * Explicit consent to re-execute tasks interrupted by a restart (marked
   * failed-interrupted on recovery) with the SAME task ID. Default false:
   * continuing a run with interrupted tasks pauses safely (awaiting_human)
   * with actionable diagnostics instead of silently replaying work whose
   * side effects are unknown. Accepted work is never re-executed either way.
   */
  retry_interrupted?: boolean;
  /**
   * Run-wide admission cancellation (e.g. the MCP handler's extra.signal).
   * Bounds ADMISSION only: once aborted, queued and future guarded dispatches
   * are rejected, while already-admitted calls run to completion (their
   * provider requests are NOT aborted) and release their slots normally.
   */
  abort?: AbortSignal;
}

export interface AutonomyResult {
  swarm_id: string;
  status: AutonomyStatus;
  phase: SwarmRecord["phase"];
  topology: { orchestrators: number; team_leads: number; specialists: number; teams: number };
  tasks: { total: number; by_status: Record<string, number> };
  calls_by_tier: Record<Tier, number>;
  total_model_calls: number;
  peak_concurrent_calls: number;
  budget: BudgetSnapshot;
  /** In-flight overshoot exposure at summary time (zero once every call settled). */
  budget_exposure?: { tokens: number; cost: number };
  /** Cumulative settled usage beyond reservations; truthful overshoot, never clamped. */
  budget_overspend?: { tokens: number; cost: number; calls: number };
  integration_rounds: number;
  rework_rounds: number;
  escalations: AutonomyState["escalations"];
  pending_human_gates: AcceptanceGate[];
  gate_results: FinalDeliverable["gate_results"] | null;
  final: FinalDeliverable | null;
  open_issues: Array<{ severity: IssueEntry["severity"]; source: string; summary: string }>;
  notes: string[];
}

const AUTONOMY_ADDENDUM = [
  "",
  "# AUTONOMOUS RUNTIME",
  "You are executed by the server's autonomous runtime, not by the host.",
  "Read the DECISION REQUEST and its JSON context, then respond with ONLY the JSON decision object.",
  "Do not call tools yourself: the runtime executes your decisions mechanically.",
].join("\n");

interface RunContext {
  coordinator: SwarmCoordinator;
  internals: CoordinatorInternals;
  sw: SwarmRecord;
  state: AutonomyState;
  guard: AutonomyCallGuard;
  opts: Required<Pick<AutonomyOptions, "strict_staffing" | "strict_gates" | "max_integration_rounds" | "max_lead_rounds" | "max_rework_rounds">>;
  /** Serializes queued-task drains so parallel lead loops never double-execute a task. */
  drainChain: Promise<unknown>;
}

function drainQueue(ctx: RunContext): Promise<number> {
  const run = ctx.drainChain.then(
    () => runQueuedTasks(ctx.coordinator, ctx.internals, ctx.sw, ctx.guard),
    () => runQueuedTasks(ctx.coordinator, ctx.internals, ctx.sw, ctx.guard)
  );
  ctx.drainChain = run.catch(() => undefined);
  return run;
}

// ---------------------------------------------------------------------------
// Interrupted-task identity on recovery: adopt, never replace
// ---------------------------------------------------------------------------

/**
 * Reconcile the durable lead-plan <-> task mapping for a team:
 * - a plan index whose recorded task exists is dispatched (adopt it, even if
 *   the crash lost the in-memory dispatched set);
 * - a recorded team task not referenced by the mapping (e.g. a checkpoint
 *   written before the mapping was persisted) is bound to the matching plan
 *   entry by objective + role, so continuation never dispatches a duplicate
 *   replacement for the same work.
 */
function reconcileLeadMapping(ctx: RunContext, teamId: string): void {
  const { sw, state } = ctx;
  const team = sw.teams[teamId];
  const plan = state.lead_plans[teamId];
  if (!team || !plan || plan.length === 0) return;
  const taskIds = state.lead_task_ids[teamId] ?? (state.lead_task_ids[teamId] = plan.map(() => null));
  const dispatched = new Set(state.lead_dispatched[teamId] ?? []);
  for (let i = 0; i < plan.length; i++) {
    const id = taskIds[i];
    if (id != null && sw.tasks[id]) dispatched.add(i);
  }
  for (const id of team.tasks) {
    if (taskIds.includes(id)) continue;
    const t = sw.tasks[id];
    if (!t) continue;
    const i = plan.findIndex(
      (p, idx) => taskIds[idx] == null && p.objective === t.spec.objective && p.specialist_role === t.specialist_role
    );
    if (i >= 0) {
      taskIds[i] = id;
      dispatched.add(i);
    }
  }
  state.lead_dispatched[teamId] = Array.from(dispatched);
  state.lead_task_ids[teamId] = [...taskIds];
}

/**
 * Handle tasks caught mid-execution by a restart. Without explicit consent
 * (retry_interrupted) the run pauses safely with actionable diagnostics; with
 * consent, interrupted tasks are re-queued under their ORIGINAL task ID via
 * the coordinator's bounded retry path and bound into the lead-plan mapping
 * so no duplicate orphan task is created. Returns true when the run paused.
 */
function handleInterruptedTasks(ctx: RunContext, retryInterrupted: boolean): boolean {
  const { sw, state, internals, coordinator } = ctx;
  const interrupted: Array<{ team_id: string; task: TaskRecord }> = [];
  for (const team of Object.values(sw.teams)) {
    for (const id of team.tasks) {
      const t = sw.tasks[id];
      if (t && isInterruptedTask(t)) interrupted.push({ team_id: team.team_id, task: t });
    }
  }
  if (interrupted.length === 0) return false;

  if (!retryInterrupted) {
    state.status = "awaiting_human";
    const listed = interrupted.map(({ task }) => `${task.task_id} (${task.spec.objective.slice(0, 120)})`).join("; ");
    const guidance =
      `Execution was interrupted by a restart; the outcome of ${interrupted.length} task(s) is unknown, so they were not re-run. ` +
      `Continue with swarm_run_autonomous { swarm_id, retry_interrupted: true } to retry them under the same task ID(s), or resolve manually. ` +
      `Interrupted: ${listed}`;
    state.notes.push(guidance);
    for (const { team_id, task } of interrupted) {
      internals.addIssue(
        sw,
        "warning",
        team_id,
        `Task ${task.task_id} interrupted by restart; explicit retry consent required`,
        guidance
      );
    }
    internals.emit(sw, "autonomy_interrupted_pause", {
      tasks: interrupted.map(({ team_id, task }) => ({
        team_id,
        task_id: task.task_id,
        objective: task.spec.objective.slice(0, 200),
        execution_attempts: task.execution_attempts ?? 0,
      })),
      next_step: "swarm_run_autonomous { swarm_id, retry_interrupted: true }",
    });
    return true;
  }

  for (const { team_id, task } of interrupted) {
    const res = coordinator.retryInterruptedTask(sw.swarm_id, task.task_id);
    if (res.retried) {
      internals.emit(sw, "autonomy_interrupted_retry", {
        team_id,
        task_id: task.task_id,
        attempt: (task.execution_attempts ?? 0) + 1,
      });
      state.notes.push(`Retrying interrupted task ${task.task_id} with the same task ID (explicit retry_interrupted consent).`);
    } else {
      internals.addIssue(
        sw,
        "error",
        team_id,
        `Interrupted task ${task.task_id} exceeded the retry attempt cap`,
        `execution_attempts=${task.execution_attempts ?? 0}; the task stays failed and requires manual resolution.`
      );
      state.escalations.push({
        team_id,
        task_id: task.task_id,
        reason: `Interrupted task retry attempt cap reached (${res.reason}); manual resolution required.`,
      });
    }
  }
  for (const teamId of Object.keys(sw.teams)) reconcileLeadMapping(ctx, teamId);
  saveAutonomyState(sw, state, internals);
  return false;
}

/** Terminate carrying the run's last gate evidence so failed gates never appear passed. */
function terminateWithEvidence(ctx: RunContext, reason: string): void {
  ctx.coordinator.terminateSwarm(ctx.sw.swarm_id, reason, { gate_results: ctx.state.last_gate_results });
}

/**
 * One-request autonomous swarm run. The orchestrator plans via a real model
 * call, team leads independently decompose/dispatch/review via real model
 * calls, specialists execute through the existing coordinator dispatch path,
 * and the orchestrator integrates with strict + human gates. Every model call
 * goes through the shared CallPipeline/BudgetTracker with event/log recording.
 */
export async function runAutonomousSwarm(
  coordinator: SwarmCoordinator,
  opts: AutonomyOptions
): Promise<AutonomyResult> {
  if (Boolean(opts.request) === Boolean(opts.swarm_id)) {
    throw new Error("Provide exactly one of `request` (new run) or `swarm_id` (continue an existing run).");
  }
  if (opts.request && !opts.init?.specialist_model && !(opts.init?.models && opts.init?.model_bindings)) {
    throw new Error("swarm_run_autonomous requires either `specialist_model` (shorthand) or both `models` and `model_bindings` for a new run.");
  }
  const internals = getCoordinatorInternals(coordinator);
  const resolved = {
    strict_staffing: opts.strict_staffing ?? true,
    strict_gates: opts.strict_gates ?? true,
    max_integration_rounds: Math.max(1, opts.max_integration_rounds ?? 4),
    max_lead_rounds: Math.max(1, opts.max_lead_rounds ?? 4),
    max_rework_rounds: Math.max(0, opts.max_rework_rounds ?? 2),
  };

  let sw: SwarmRecord;
  let state: AutonomyState;
  let suggestedPlan: SwarmPlan | undefined;

  if (opts.swarm_id) {
    sw = coordinator.getSwarm(opts.swarm_id);
    state = getAutonomyState(sw) ?? freshAutonomyState();
    if (sw.final) {
      state.status = sw.final.status === "delivered" ? "delivered" : "terminated";
      return buildResult(sw, state, new AutonomyCallGuard(sw.limits.max_concurrent_specialists, 0), coordinator.getBudget(sw.swarm_id), internals.budgets.get(sw.swarm_id));
    }
  } else {
    const init = await coordinator.initSwarm({
      ...(opts.init ?? {}),
      request: opts.request!,
      profile_hint: opts.profile_hint ?? opts.init?.profile_hint,
      complexity: opts.complexity ?? opts.init?.complexity ?? "auto",
    });
    sw = coordinator.getSwarm(init.swarm_id);
    state = freshAutonomyState();
    suggestedPlan = init.suggested_plan;
    state.notes.push(...(init.warnings ?? []));
  }

  applyHumanGateDecisions(sw, state, internals, opts.human_gate_results);

  const guard = new AutonomyCallGuard(
    Math.max(1, sw.limits.max_concurrent_specialists),
    Math.max(1, opts.max_model_calls ?? 400),
    {
      abort: opts.abort,
      // Bounded queue wait by default: the same task timeout the pipeline uses
      // for provider calls. Non-finite/non-positive limits fall back to 120s,
      // mirroring the adapter timeout convention (limits arrive unvalidated).
      timeoutMs:
        Number.isFinite(sw.limits.timeout_seconds_per_task) && sw.limits.timeout_seconds_per_task > 0
          ? sw.limits.timeout_seconds_per_task * 1000
          : 120_000,
    }
  );
  const ctx: RunContext = { coordinator, internals, sw, state, guard, opts: resolved, drainChain: Promise.resolve() };

  internals.emit(sw, "autonomy_started", {
    mode: opts.swarm_id ? "continue" : "new",
    max_model_calls: opts.max_model_calls ?? 400,
    strict_gates: resolved.strict_gates,
    retry_interrupted: opts.retry_interrupted === true,
  });

  // Interrupted work is adopted under its original task ID only with explicit
  // consent; otherwise the run pauses before any lead loop can dispatch a
  // duplicate replacement. Accepted work is never re-executed either way.
  if (opts.swarm_id && handleInterruptedTasks(ctx, opts.retry_interrupted === true)) {
    // Emit before the checkpoint so the saved state carries completion evidence.
    internals.emit(sw, "autonomy_completed", { status: state.status, calls: sw.call_logs.length });
    saveAutonomyState(sw, state, internals);
    return buildResult(sw, state, guard, coordinator.getBudget(sw.swarm_id), internals.budgets.get(sw.swarm_id));
  }

  try {
    if (!sw.blackboard.plan) {
      await planningRound(ctx, suggestedPlan, opts.staffing);
    }
    await Promise.all(
      Object.keys(sw.teams).map((teamId) =>
        runLeadLoop(ctx, teamId).catch((e) => {
          if (e instanceof AutonomyLimitError) throw e;
          if (e instanceof SwarmAdapterError && e.code === "budget_exceeded") throw e;
          const msg = redactSecrets((e as Error).message);
          sw.teams[teamId].status = "stalled";
          internals.addIssue(sw, "error", teamId, `Lead loop failed: ${msg}`);
          state.escalations.push({ team_id: teamId, reason: `Lead loop failed: ${msg}` });
          safeMessage(ctx, `${teamId}_lead`, "orchestrator", `Lead loop failed: ${msg}`, "escalation");
        })
      )
    );
    await integrationLoop(ctx);
  } catch (e) {
    if (e instanceof AutonomyLimitError && e.kind === "call_cap") {
      state.status = "call_cap_reached";
      terminateWithEvidence(ctx, e.message);
    } else if (e instanceof SwarmAdapterError && e.code === "budget_exceeded") {
      state.status = "budget_exhausted";
      terminateWithEvidence(ctx, `Budget exhausted during autonomous run: ${e.message}`);
    } else if (e instanceof AutonomyLimitError) {
      state.status = "budget_exhausted";
      terminateWithEvidence(ctx, e.message);
    } else {
      state.status = "failed";
      const msg = redactSecrets((e as Error).message);
      internals.addIssue(sw, "error", "autonomy", `Autonomous run failed: ${msg}`);
      try {
        terminateWithEvidence(ctx, msg);
      } catch {
        // termination before planning may itself fail; the issue above records the cause
      }
    }
  }

  if (state.status === "running") state.status = "terminated";
  // Emit before the final checkpoint so the saved state carries completion
  // evidence; emitting afterwards would leave autonomy_completed unpersisted.
  internals.emit(sw, "autonomy_completed", { status: state.status, calls: sw.call_logs.length });
  saveAutonomyState(sw, state, internals);
  return buildResult(sw, state, guard, coordinator.getBudget(sw.swarm_id), internals.budgets.get(sw.swarm_id));
}

// ---------------------------------------------------------------------------
// Reasoning calls (orchestrator + leads) through the shared pipeline
// ---------------------------------------------------------------------------

async function reasoningCall<T>(
  ctx: RunContext,
  agent: AgentInstance,
  userText: string,
  schema: JSONSchema
): Promise<T> {
  const { sw, internals, coordinator, guard } = ctx;
  const budget = internals.budgets.get(sw.swarm_id);
  if (!budget) throw new Error(`No budget tracker for swarm "${sw.swarm_id}".`);
  const result = await guard.run(sw, () =>
    coordinator.pipeline.execute({
      swarm_id: sw.swarm_id,
      config: sw.config,
      limits: sw.limits,
      budget,
      agent: { agent_id: agent.agent_id, tier: agent.tier, team_id: agent.team_id, role_id: agent.role_id },
      request: {
        system: `${agent.system_prompt}${AUTONOMY_ADDENDUM}`,
        messages: [{ role: "user", content: [{ type: "text", text: userText }] }],
        response_format: { type: "json", schema },
      },
      requirements: { needs_structured_output: true },
      callbacks: {
        onEvent: (type, payload) => internals.emit(sw, type, payload),
        onLog: (entry) => sw.call_logs.push(entry),
        onFallback: (info) =>
          internals.logDecision(
            sw,
            "router",
            "routing",
            `Fallback ${info.from} -> ${info.to} on ${info.agent_id}`,
            `Reason: ${info.reason}`
          ),
        onBudgetThreshold: (level, bSnap) =>
          internals.addIssue(
            sw,
            level === 95 ? "error" : "warning",
            "budget",
            level === 95 ? "Budget reached >=95%: optional work frozen." : "Budget reached >=80%: monitor remaining spend.",
            `tokens=${bSnap.total_tokens}/${bSnap.token_budget_total}, cost=${bSnap.total_cost}/${bSnap.cost_ceiling}`
          ),
      },
    })
  );
  return result.parsed_json as T;
}

function decisionUserText(marker: string, instructions: string[], context: unknown): string {
  return [
    `# DECISION REQUEST: ${marker}`,
    ...instructions,
    "",
    "# CONTEXT (JSON)",
    JSON.stringify(context, null, 2),
  ].join("\n");
}

function safeMessage(ctx: RunContext, from: string, to: string, body: string, subject?: string): void {
  try {
    ctx.coordinator.sendMessage({ swarm_id: ctx.sw.swarm_id, from, to, body, subject });
  } catch (e) {
    ctx.internals.addIssue(
      ctx.sw,
      "warning",
      from,
      `Message to "${to}" rejected by messaging rules`,
      redactSecrets((e as Error).message)
    );
  }
}

function applyDecisionMessages(ctx: RunContext, from: string, messages?: Array<{ to: string; body: string; subject?: string }>): void {
  for (const m of messages ?? []) {
    safeMessage(ctx, from, m.to, m.body, m.subject);
  }
}

// ---------------------------------------------------------------------------
// Orchestrator: planning
// ---------------------------------------------------------------------------

async function planningRound(ctx: RunContext, suggestedPlan?: SwarmPlan, staffing?: StaffingTargets): Promise<void> {
  const { sw, internals, coordinator, state } = ctx;
  const orchestrator = sw.orchestrator;
  if (!orchestrator) throw new Error("Swarm has no orchestrator instance.");

  let plan = suggestedPlan;
  if (!plan && !sw.classification.requires_meta_prompt) {
    const profile = coordinator.profiles.get(sw.classification.profile_id);
    if (profile) {
      plan = coordinator.profiles.buildSuggestedPlan(
        sw.swarm_id,
        profile,
        sw.request,
        sw.classification.complexity,
        sw.limits.max_teams,
        sw.limits.max_specialists_per_team,
        sw.constraints?.must_include_teams,
        sw.constraints?.must_exclude_teams
      );
    }
  }
  if (plan && staffing && (staffing.target_teams || staffing.target_specialists)) {
    const scaled = scalePlanStaffing(plan, staffing, sw.limits);
    plan = scaled.plan;
    state.notes.push(...scaled.notes);
  }

  const mail = collectMailWindow(sw, orchestrator.agent_id, state.mailbox_cursors);
  const pool = coordinator.router.getApprovedPool(sw.config);
  const decision = await reasoningCall<OrchestratorPlanDecision>(
    ctx,
    orchestrator,
    decisionUserText(
      "PLAN",
      [
        "Plan this swarm. approve_suggested accepts the suggested plan as-is; submit_plan supplies a complete SwarmPlan; abort stops the run.",
        "Staff enough teams and specialists for the complexity. Keep interface contracts and acceptance gates (including requires_human gates).",
      ],
      {
        mission: sw.request,
        classification: sw.classification,
        limits: sw.limits,
        suggested_plan: plan ?? null,
        requires_meta_prompt: sw.classification.requires_meta_prompt,
        model_selection: sw.config.model_selection,
        model_catalog: sw.config.model_selection === "assisted" ? buildModelCatalogText(sw.config.models, pool) : undefined,
        mailbox: mailContext(mail.messages),
      }
    ),
    ORCHESTRATOR_PLAN_SCHEMA
  );
  markMailConsumed(sw, orchestrator.agent_id, state.mailbox_cursors, mail);
  saveAutonomyState(sw, state, internals);
  applyDecisionMessages(ctx, orchestrator.agent_id, decision.messages);
  internals.emit(sw, "autonomy_plan_decision", { action: decision.action, rationale: decision.rationale.slice(0, 400) });

  if (decision.action === "abort") {
    state.status = "terminated";
    terminateWithEvidence(ctx, `Orchestrator aborted planning: ${decision.rationale}`);
    return;
  }

  let finalPlan: SwarmPlan | undefined;
  if (decision.action === "approve_suggested") {
    finalPlan = plan;
    if (!finalPlan) {
      throw new Error(
        "Orchestrator approved a suggested plan, but none exists (custom domain). The orchestrator must use submit_plan with a complete SwarmPlan."
      );
    }
  } else {
    if (!decision.plan || typeof decision.plan !== "object") {
      throw new Error("Orchestrator chose submit_plan but did not provide a plan object.");
    }
    finalPlan = { ...(decision.plan as unknown as SwarmPlan), swarm_id: sw.swarm_id };
  }

  const submitted = coordinator.submitPlan(finalPlan, { strict_staffing: ctx.opts.strict_staffing });
  state.notes.push(...submitted.warnings);
  coordinator.spawnTeam(sw.swarm_id);
  internals.logDecision(
    sw,
    "orchestrator",
    "planning",
    `Autonomous planning approved ${submitted.team_count} teams / ${submitted.total_specialists} specialists`,
    decision.rationale
  );
  saveAutonomyState(sw, state, internals);
}

// ---------------------------------------------------------------------------
// Team leads: decompose -> dispatch -> review -> mailbox follow-ups
// ---------------------------------------------------------------------------

function leadContext(ctx: RunContext, teamId: string, mail: MailWindow): Record<string, unknown> {
  const { sw, state } = ctx;
  const team = sw.teams[teamId];
  const contracts = Object.values(sw.blackboard.contracts).filter(
    (c) => c.from_team === teamId || c.to_team === teamId
  );
  return {
    team_id: teamId,
    mandate: team.mandate,
    produces: team.produces,
    consumes: team.consumes,
    specialists: team.specialists.map((s) => ({ agent_id: s.agent_id, role_id: s.role_id, title: s.title, status: s.status })),
    contracts: contracts.map((c) => ({ contract_id: c.contract_id, from_team: c.from_team, to_team: c.to_team, artifact: c.artifact, format: c.format })),
    upstream_artifacts: collectUpstreamArtifacts(sw, teamId),
    existing_tasks: team.tasks.map((id) => ({ task_id: id, objective: sw.tasks[id].spec.objective.slice(0, 160), status: sw.tasks[id].status })),
    mailbox: mailContext(mail.messages),
    // runLeadLoop records the current 1-based lead round before building this
    // context (initial decomposition = 1, follow-ups = 2, 3, ...), so adding 1
    // here would show the lead a round number one ahead of the persisted state
    // and the emitted autonomy_lead_round events.
    round: state.lead_rounds[teamId] ?? 1,
    max_review_rounds: sw.limits.max_review_rounds,
  };
}

async function runLeadLoop(ctx: RunContext, teamId: string, forceFollowUp = false): Promise<void> {
  const { sw, internals, state } = ctx;
  const team = sw.teams[teamId];
  const lead = team?.lead;
  if (!team || !lead) return;
  if (team.status === "completed" && !forceFollowUp) return;

  if (!state.lead_plans[teamId] || state.lead_plans[teamId].length === 0) {
    // The initial decomposition is lead round 1. Record it before the call so
    // the context, events and checkpoint agree on the current round; ??= keeps
    // a resumed re-decompose (crash before the plan was persisted) on round 1
    // instead of consuming another round.
    state.lead_rounds[teamId] ??= 1;
    const mail = collectMailWindow(sw, lead.agent_id, state.mailbox_cursors);
    const decision = await reasoningCall<LeadTasksDecision>(
      ctx,
      lead,
      decisionUserText(
        "DECOMPOSE",
        [
          "Decompose your team mandate into narrow one-pass specialist tasks (one per specialist where possible).",
          "Use depends_on_local (indices into your tasks array) to order dependent work; the runtime injects accepted upstream artifacts automatically.",
          "action: dispatch_tasks | request_input (ask orchestrator) | escalate (contract conflict/missing input) | complete (nothing to do).",
        ],
        leadContext(ctx, teamId, mail)
      ),
      LEAD_TASKS_SCHEMA
    );
    markMailConsumed(sw, lead.agent_id, state.mailbox_cursors, mail);
    saveAutonomyState(sw, state, internals);
    applyDecisionMessages(ctx, lead.agent_id, decision.messages);
    internals.emit(sw, "autonomy_lead_decomposed", { team_id: teamId, action: decision.action, tasks: decision.tasks?.length ?? 0 });

    if (decision.action === "escalate" || decision.action === "request_input") {
      const reason = `${decision.action}: ${decision.rationale}`;
      state.escalations.push({ team_id: teamId, reason });
      safeMessage(ctx, lead.agent_id, "orchestrator", reason, decision.action);
      internals.addIssue(sw, "warning", teamId, `Lead ${decision.action}`, decision.rationale);
      saveAutonomyState(sw, state, internals);
      return;
    }
    if (decision.action === "complete" || !decision.tasks || decision.tasks.length === 0) {
      // "Nothing new to decompose" must still settle recorded team work (e.g.
      // re-queued interrupted tasks or host-queued tasks), not strand it.
      await dispatchAndReview(ctx, teamId);
      saveAutonomyState(sw, state, internals);
      await leadHandoff(ctx, teamId);
      return;
    }
    const maxTasks = Math.max(1, team.specialists.length * 2);
    state.lead_plans[teamId] = decision.tasks.slice(0, maxTasks);
    state.lead_dispatched[teamId] = [];
    state.lead_task_ids[teamId] = state.lead_plans[teamId].map(() => null);
  }

  await dispatchAndReview(ctx, teamId);

  // Round 1 is the initial decomposition; follow-ups are rounds 2..max+1, so
  // max_lead_rounds still bounds the number of FOLLOW-UP rounds (the counter
  // persists across rework continuations). A legacy checkpoint without the
  // counter has already decomposed if it carries a plan, hence the ?? 1 floor.
  let round = state.lead_rounds[teamId] ?? 1;
  while (round <= ctx.opts.max_lead_rounds) {
    const mail = collectMailWindow(sw, lead.agent_id, state.mailbox_cursors);
    const blocked = team.tasks.map((id) => sw.tasks[id]).filter((t) => t.status === "blocked" || t.status === "pending_deps");
    if (!forceFollowUp && mail.messages.length === 0 && blocked.length === 0) break;
    forceFollowUp = false;
    round += 1;
    state.lead_rounds[teamId] = round;

    const decision = await reasoningCall<LeadTasksDecision>(
      ctx,
      lead,
      decisionUserText(
        "DECOMPOSE",
        [
          "Follow-up round: consume mailbox messages, unblock blocked tasks, or dispatch remaining work.",
          "Respond with dispatch_tasks (new tasks only), escalate, request_input, or complete.",
        ],
        {
          ...leadContext(ctx, teamId, mail),
          blocked_tasks: blocked.map((t) => ({ task_id: t.task_id, objective: t.spec.objective.slice(0, 160), needs: t.envelope?.needs ?? [] })),
        }
      ),
      LEAD_TASKS_SCHEMA
    );
    markMailConsumed(sw, lead.agent_id, state.mailbox_cursors, mail);
    saveAutonomyState(sw, state, internals);
    applyDecisionMessages(ctx, lead.agent_id, decision.messages);
    internals.emit(sw, "autonomy_lead_round", { team_id: teamId, round, action: decision.action });

    if (decision.action === "escalate" || decision.action === "request_input") {
      const reason = `${decision.action}: ${decision.rationale}`;
      state.escalations.push({ team_id: teamId, reason });
      safeMessage(ctx, lead.agent_id, "orchestrator", reason, decision.action);
      break;
    }
    if (decision.action === "dispatch_tasks" && decision.tasks && decision.tasks.length > 0) {
      const base = state.lead_plans[teamId].length;
      const maxTasks = Math.max(1, team.specialists.length * 2);
      const added = decision.tasks.slice(0, Math.max(0, maxTasks * 2 - base));
      // Local dep indices in follow-up tasks refer to the appended batch; rebase them.
      for (const t of added) {
        if (t.depends_on_local) t.depends_on_local = t.depends_on_local.map((i) => i + base);
      }
      state.lead_plans[teamId].push(...added);
      state.lead_task_ids[teamId].push(...added.map(() => null));
      await dispatchAndReview(ctx, teamId);
      continue;
    }
    // Overflow beyond this round's FIFO window stays pending: drain it in the
    // next bounded follow-up round instead of stranding it after "complete".
    if (collectMailWindow(sw, lead.agent_id, state.mailbox_cursors).messages.length === 0) break;
  }

  await leadHandoff(ctx, teamId);
  saveAutonomyState(sw, state, internals);
}

async function leadHandoff(ctx: RunContext, teamId: string): Promise<void> {
  const { sw } = ctx;
  const team = sw.teams[teamId];
  const tasks = team.tasks.map((id) => sw.tasks[id]);
  const accepted = tasks.filter((t) => t.status === "accepted").length;
  const problems = tasks.filter((t) => !["accepted", "frozen_budget"].includes(t.status));
  const body =
    `Team ${teamId} handoff: ${accepted}/${tasks.length} task(s) accepted.` +
    (problems.length > 0 ? ` Unfinished: ${problems.map((t) => `${t.task_id}(${t.status})`).join(", ")}.` : "") +
    ` Mandate: ${team.mandate.slice(0, 200)}`;
  safeMessage(ctx, `${teamId}_lead`, "orchestrator", body, "handoff");
  if (problems.length === 0 && accepted > 0) team.status = "completed";
}

async function dispatchAndReview(ctx: RunContext, teamId: string): Promise<void> {
  const { sw, state } = ctx;
  const team = sw.teams[teamId];
  reconcileLeadMapping(ctx, teamId);
  const tasks = state.lead_plans[teamId] ?? [];
  const taskIds = state.lead_task_ids[teamId] ?? [];
  const dispatched = new Set(state.lead_dispatched[teamId] ?? []);

  let progress = true;
  let passes = 0;
  const maxPasses = tasks.length * (sw.limits.max_review_rounds + 2) + 2;
  while (progress && passes++ < maxPasses) {
    progress = false;
    const ready: Array<{ task: LeadTask; index: number }> = [];
    for (let i = 0; i < tasks.length; i++) {
      // A mapped, existing task is adopted as dispatched (never re-created).
      // A mapped but missing task (crash between persisting the mapping and
      // creating the record) is re-dispatched under the SAME preallocated ID.
      const mappedId = taskIds[i];
      if (dispatched.has(i) && mappedId != null && sw.tasks[mappedId]) continue;
      const localDeps = tasks[i].depends_on_local ?? [];
      const depsReady = localDeps.every((d) => {
        const depId = taskIds[d];
        return dispatched.has(d) && depId != null && sw.tasks[depId]?.status === "accepted";
      });
      if (depsReady) ready.push({ task: tasks[i], index: i });
    }
    if (ready.length > 0) {
      await dispatchWave(ctx, teamId, ready, taskIds, dispatched);
      progress = true;
    }
    await reviewAndDrain(ctx, teamId);
  }
  saveAutonomyState(sw, state, ctx.internals);
}

async function dispatchWave(
  ctx: RunContext,
  teamId: string,
  ready: Array<{ task: LeadTask; index: number }>,
  taskIds: Array<string | null>,
  dispatched: Set<number>
): Promise<void> {
  const { sw, coordinator, guard, state } = ctx;
  const team = sw.teams[teamId];
  const usedAgents = new Set<string>();

  const assignments: Array<{ task: LeadTask; index: number; agent: AgentInstance }> = [];
  for (const { task, index } of ready) {
    let agent: AgentInstance | undefined;
    if (task.agent_id) agent = team.specialists.find((s) => s.agent_id === task.agent_id);
    if (!agent) {
      const roleMatches = team.specialists.filter((s) => s.role_id === task.specialist_role);
      agent = roleMatches.find((s) => s.status === "idle" && !usedAgents.has(s.agent_id)) ?? roleMatches.find((s) => !usedAgents.has(s.agent_id)) ?? roleMatches[0];
    }
    if (!agent) {
      ctx.internals.addIssue(sw, "warning", teamId, `No specialist for role "${task.specialist_role}"`, task.objective.slice(0, 200));
      dispatched.add(index);
      state.lead_dispatched[teamId] = Array.from(dispatched);
      continue;
    }
    usedAgents.add(agent.agent_id);
    assignments.push({ task, index, agent });
  }

  // Serialize per agent identity; parallelize across distinct agents.
  const byAgent = new Map<string, Array<{ task: LeadTask; index: number }>>();
  for (const a of assignments) {
    const list = byAgent.get(a.agent.agent_id) ?? [];
    list.push({ task: a.task, index: a.index });
    byAgent.set(a.agent.agent_id, list);
  }

  await Promise.all(
    Array.from(byAgent.entries()).map(async ([agentId, list]) => {
      for (const { task, index } of list) {
        const localDepIds = (task.depends_on_local ?? [])
          .map((d) => taskIds[d])
          .filter((id): id is string => typeof id === "string");
        const dependsOn = Array.from(new Set([...(task.depends_on ?? []), ...localDepIds]));
        const upstream: Record<string, unknown> = {};
        for (const depId of localDepIds) {
          const dep = sw.tasks[depId];
          if (dep?.status === "accepted" && dep.envelope) {
            upstream[depId] = { objective: dep.spec.objective.slice(0, 200), deliverable: boundedDeliverable(dep.envelope.deliverable) };
          }
        }
        const contractInputs = collectUpstreamArtifacts(sw, teamId);
        const spec = {
          objective: task.objective,
          output_spec: task.output_spec,
          acceptance: task.acceptance,
          constraints: task.constraints,
          inputs: {
            ...(task.inputs ?? {}),
            ...(Object.keys(upstream).length > 0 ? { upstream_artifacts: upstream } : {}),
            ...(Object.keys(contractInputs).length > 0 ? { contract_inputs: contractInputs } : {}),
          },
          depends_on: dependsOn.length > 0 ? dependsOn : undefined,
          optional: task.optional,
        };
        // Preallocate the task ID and persist the plan-index -> task_id mapping
        // BEFORE the dispatch/provider call. A crash at any point after this
        // checkpoint is recoverable without a duplicate task: the mapping either
        // names an existing task (adopted) or a missing one (re-dispatched under
        // the same ID).
        const preallocatedId = taskIds[index] ?? `task_${crypto.randomUUID().slice(0, 8)}`;
        taskIds[index] = preallocatedId;
        dispatched.add(index);
        state.lead_dispatched[teamId] = Array.from(dispatched);
        state.lead_task_ids[teamId] = [...taskIds];
        saveAutonomyState(sw, state, ctx.internals);
        const record = await guard.run(sw, () =>
          coordinator.dispatchTask({
            swarm_id: sw.swarm_id,
            team_id: teamId,
            specialist_role: task.specialist_role,
            agent_id: agentId,
            task: spec,
            task_id: preallocatedId,
          })
        );
        taskIds[index] = record.task_id;
        dispatched.add(index);
        state.lead_dispatched[teamId] = Array.from(dispatched);
        state.lead_task_ids[teamId] = [...taskIds];
        ctx.internals.emit(sw, "autonomy_task_dispatched", {
          team_id: teamId,
          task_id: record.task_id,
          agent_id: agentId,
          status: record.status,
          depends_on: dependsOn,
        });
      }
    })
  );
}

async function reviewAndDrain(ctx: RunContext, teamId: string): Promise<void> {
  const { sw, coordinator, guard, state } = ctx;
  const team = sw.teams[teamId];
  const lead = team.lead!;
  let passes = 0;
  const maxPasses = (team.tasks.length + 1) * (sw.limits.max_review_rounds + 2) + 2;

  while (passes++ < maxPasses) {
    const teamTasks = team.tasks.map((id) => sw.tasks[id]).filter(Boolean);
    const awaiting = teamTasks.filter((t) => t.status === "awaiting_review");
    if (awaiting.length === 0) {
      const executed = await drainQueue(ctx);
      // The coordinator pump may still be executing this team's tasks in the
      // background (e.g. dependents unblocked by an acceptance). Wait for them
      // with a real timer yield so provider timeouts can fire; a tight promise
      // loop here would starve the event loop and hang the run.
      const inFlight = teamTasks.some((t) => t.status === "running" || t.status === "queued");
      if (executed === 0 && !inFlight) break;
      await new Promise((r) => setTimeout(r, 2));
      continue;
    }
    // Serialize reviews/revisions per specialist identity; parallel across agents.
    const byAgent = new Map<string, TaskRecord[]>();
    for (const task of awaiting) {
      const list = byAgent.get(task.agent_id) ?? [];
      list.push(task);
      byAgent.set(task.agent_id, list);
    }
    await Promise.all(
      Array.from(byAgent.values()).map(async (agentTasks) => {
        for (const task of agentTasks) {
          let rounds = 0;
          while (task.status === "awaiting_review" && rounds <= sw.limits.max_review_rounds) {
            rounds += 1;
            const decision = await reasoningCall<LeadReviewDecision>(
              ctx,
              lead,
              decisionUserText(
                "REVIEW",
                [
                  "Review this specialist deliverable against its acceptance criteria, point by point.",
                  "verdict: accept | revise (concrete feedback deltas) | reject. The runtime enforces max_review_rounds.",
                ],
                {
                  task_id: task.task_id,
                  objective: task.spec.objective,
                  output_spec: task.spec.output_spec,
                  acceptance: task.spec.acceptance,
                  deliverable: task.envelope?.deliverable ?? null,
                  envelope_status: task.envelope?.status ?? null,
                  round: task.review_rounds + 1,
                  max_rounds: sw.limits.max_review_rounds,
                  prior_reviews: task.reviews,
                }
              ),
              LEAD_REVIEW_SCHEMA
            );
            ctx.internals.emit(sw, "autonomy_lead_review", {
              team_id: teamId,
              task_id: task.task_id,
              verdict: decision.verdict,
              round: task.review_rounds + 1,
            });
            const res = await guard.run(sw, () =>
              coordinator.reviewTask({
                swarm_id: sw.swarm_id,
                task_id: task.task_id,
                verdict: decision.verdict,
                feedback: decision.feedback,
                reviewer: lead.agent_id,
                auto_redispatch: decision.verdict === "revise",
              })
            );
            if (res.escalated) {
              const reason = `Task ${task.task_id} escalated after review: ${res.message}`;
              state.escalations.push({ team_id: teamId, task_id: task.task_id, reason });
              safeMessage(ctx, lead.agent_id, "orchestrator", reason, "escalation");
              break;
            }
          }
        }
      })
    );
  }
}

// ---------------------------------------------------------------------------
// Orchestrator: integration, gates, escalation
// ---------------------------------------------------------------------------

function deliveryPreconditions(sw: SwarmRecord): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  const specialistCalls = sw.call_logs.filter((l) => l.tier === "specialist" && !l.error).length;
  if (specialistCalls === 0) problems.push("No specialist work was executed; an empty swarm cannot be delivered.");
  for (const team of Object.values(sw.teams)) {
    const tasks = team.tasks.map((id) => sw.tasks[id]).filter(Boolean);
    const accepted = tasks.filter((t) => t.status === "accepted");
    if (team.optional) continue;
    if (accepted.length === 0) {
      problems.push(`Required team "${team.team_id}" has no accepted deliverables.`);
      continue;
    }
    const unfinished = tasks.filter((t) => t.status !== "accepted");
    if (unfinished.length > 0) {
      problems.push(
        `Required team "${team.team_id}" has ${unfinished.length} unaccepted task(s): ${unfinished.map((t) => `${t.task_id}(${t.status})`).join(", ")}.`
      );
    }
  }
  return { ok: problems.length === 0, problems };
}

function evaluateGates(
  sw: SwarmRecord,
  state: AutonomyState,
  proposed: OrchestratorIntegrationDecision["gate_results"],
  strict: boolean
): { ok: boolean; pending: AcceptanceGate[]; results: FinalDeliverable["gate_results"] } {
  const gates = sw.blackboard.plan?.gates ?? [];
  const blockingIssues = sw.blackboard.issues.filter(
    (i) => i.status === "open" && (i.severity === "blocker" || i.severity === "error")
  );
  const results: FinalDeliverable["gate_results"] = [];
  const pending: AcceptanceGate[] = [];
  let allPassed = true;

  for (const gate of gates) {
    if (gate.requires_human) {
      const human = state.human_gates[gate.gate_id];
      if (!human) {
        pending.push(gate);
        allPassed = false;
        results.push({ gate_id: gate.gate_id, passed: false, notes: "Awaiting human decision (requires_human)." });
        continue;
      }
      results.push({ gate_id: gate.gate_id, passed: human.passed, notes: human.notes ?? "Human decision recorded." });
      if (!human.passed) allPassed = false;
      continue;
    }
    const r = proposed?.find((x) => x.gate_id === gate.gate_id);
    let passed = r?.passed === true;
    if (strict && blockingIssues.length > 0) passed = false;
    results.push({
      gate_id: gate.gate_id,
      passed,
      notes: r?.notes ?? (passed ? "Evaluated by orchestrator." : "No passing evidence provided by orchestrator."),
    });
    if (!passed) allPassed = false;
  }
  return { ok: allPassed && pending.length === 0, pending, results };
}

function integrationContext(ctx: RunContext, mail: MailWindow): Record<string, unknown> {
  const { sw, state } = ctx;
  const budget = ctx.coordinator.getBudget(sw.swarm_id);
  const pre = deliveryPreconditions(sw);
  return {
    mission: sw.request,
    teams: Object.values(sw.teams).map((t) => {
      const tasks = t.tasks.map((id) => sw.tasks[id]).filter(Boolean);
      const byStatus: Record<string, number> = {};
      for (const task of tasks) byStatus[task.status] = (byStatus[task.status] ?? 0) + 1;
      return { team_id: t.team_id, optional: t.optional, status: t.status, task_count: tasks.length, by_status: byStatus };
    }),
    gates: sw.blackboard.plan?.gates ?? [],
    human_gate_decisions: state.human_gates,
    escalations: state.escalations,
    open_issues: sw.blackboard.issues
      .filter((i) => i.status === "open")
      .map((i) => ({ severity: i.severity, source: i.source, summary: i.summary })),
    budget: {
      total_tokens: budget.total_tokens,
      token_budget_total: budget.token_budget_total,
      token_pct: budget.token_pct,
      total_cost: budget.total_cost,
      cost_ceiling: budget.cost_ceiling,
      cost_pct: budget.cost_pct,
    },
    delivery_preconditions: pre,
    mailbox: mailContext(mail.messages),
    // integrationLoop increments the counter before building this context, so
    // it already holds the current 1-based round; adding 1 here would show the
    // orchestrator a round number one ahead of the persisted state.
    integration_round: state.integration_rounds,
    rounds_left: ctx.opts.max_integration_rounds - state.integration_rounds,
    runtime_notes: state.notes.slice(-12),
  };
}

async function integrationLoop(ctx: RunContext): Promise<void> {
  const { sw, internals, coordinator, state } = ctx;
  const orchestrator = sw.orchestrator!;

  while (state.integration_rounds < ctx.opts.max_integration_rounds) {
    state.integration_rounds += 1;
    const mail = collectMailWindow(sw, orchestrator.agent_id, state.mailbox_cursors);
    const decision = await reasoningCall<OrchestratorIntegrationDecision>(
      ctx,
      orchestrator,
      decisionUserText(
        "INTEGRATE",
        [
          "All team lead loops have settled. Decide: deliver (with gate_results evidence for every gate), rework (targeted team instructions), escalate_human, or terminate.",
          "requires_human gates can only pass via recorded human decisions; the runtime refuses delivery while they are pending or any gate fails.",
        ],
        integrationContext(ctx, mail)
      ),
      ORCHESTRATOR_INTEGRATION_SCHEMA
    );
    markMailConsumed(sw, orchestrator.agent_id, state.mailbox_cursors, mail);
    saveAutonomyState(sw, state, internals);
    applyDecisionMessages(ctx, orchestrator.agent_id, decision.messages);
    internals.emit(sw, "autonomy_integration_decision", {
      round: state.integration_rounds,
      action: decision.action,
      rationale: decision.rationale.slice(0, 400),
    });
    internals.logDecision(sw, "orchestrator", "gate", `Integration round ${state.integration_rounds}: ${decision.action}`, decision.rationale);

    if (decision.action === "terminate") {
      state.status = "terminated";
      terminateWithEvidence(ctx, `Orchestrator terminated: ${decision.rationale}`);
      return;
    }

    if (decision.action === "escalate_human") {
      state.status = "awaiting_human";
      state.notes.push(`Orchestrator escalated to human: ${decision.rationale}`);
      internals.emit(sw, "autonomy_awaiting_human", { reason: decision.rationale, pending_gates: pendingHumanGates(sw, state).map((g) => g.gate_id) });
      saveAutonomyState(sw, state, internals);
      return;
    }

    if (decision.action === "rework") {
      if (state.rework_rounds >= ctx.opts.max_rework_rounds) {
        state.status = "terminated";
        terminateWithEvidence(ctx, `Rework rounds exhausted (${ctx.opts.max_rework_rounds}): ${decision.rationale}`);
        return;
      }
      const targets = (decision.rework ?? []).filter((r) => sw.teams[r.team_id]);
      if (targets.length === 0) {
        state.notes.push(`Rework round ${state.integration_rounds} named no valid teams; continuing.`);
        continue;
      }
      state.rework_rounds += 1;
      for (const r of targets) {
        safeMessage(ctx, orchestrator.agent_id, `${r.team_id}_lead`, r.instruction, "rework");
      }
      saveAutonomyState(sw, state, internals);
      await Promise.all(
        targets.map((r) =>
          runLeadLoop(ctx, r.team_id, true).catch((e) => {
            if (e instanceof AutonomyLimitError) throw e;
            if (e instanceof SwarmAdapterError && e.code === "budget_exceeded") throw e;
            internals.addIssue(sw, "error", r.team_id, `Rework lead loop failed`, redactSecrets((e as Error).message));
          })
        )
      );
      continue;
    }

    // deliver
    const pre = deliveryPreconditions(sw);
    const gateEval = evaluateGates(sw, state, decision.gate_results, ctx.opts.strict_gates);
    state.last_gate_results = gateEval.results;
    if (gateEval.pending.length > 0) {
      state.status = "awaiting_human";
      internals.emit(sw, "autonomy_awaiting_human", { pending_gates: gateEval.pending.map((g) => g.gate_id) });
      saveAutonomyState(sw, state, internals);
      return;
    }
    if (!pre.ok || !gateEval.ok) {
      const failed = gateEval.results.filter((g) => !g.passed).map((g) => g.gate_id);
      const refusal = `Delivery refused (round ${state.integration_rounds}): ${[...pre.problems, ...failed.map((g) => `gate ${g} failed`)].join("; ")}`;
      state.notes.push(refusal);
      internals.addIssue(sw, "warning", "orchestrator", "Delivery refused by runtime gates", refusal);
      internals.emit(sw, "autonomy_delivery_refused", { round: state.integration_rounds, problems: pre.problems, failed_gates: failed });
      saveAutonomyState(sw, state, internals);
      continue;
    }

    const handoffNotes: Record<string, string> = {};
    for (const msg of sw.blackboard.messages) {
      if (msg.subject === "handoff" && msg.from.endsWith("_lead")) {
        handoffNotes[msg.from.slice(0, -5)] = msg.body;
      }
    }
    coordinator.mergeSwarm({
      swarm_id: sw.swarm_id,
      summary: decision.summary,
      gate_results: gateEval.results,
      handoff_notes: handoffNotes,
    });
    state.status = "delivered";
    saveAutonomyState(sw, state, internals);
    return;
  }

  state.status = "terminated";
  terminateWithEvidence(ctx, `Integration rounds exhausted (${ctx.opts.max_integration_rounds}) without a passing delivery.`);
}

// ---------------------------------------------------------------------------
// Human gates + result assembly
// ---------------------------------------------------------------------------

function applyHumanGateDecisions(
  sw: SwarmRecord,
  state: AutonomyState,
  internals: CoordinatorInternals,
  decisions?: AutonomyOptions["human_gate_results"]
): void {
  for (const d of decisions ?? []) {
    state.human_gates[d.gate_id] = { passed: d.passed, notes: d.notes };
    internals.logDecision(sw, "user", "gate", `Human decision for ${d.gate_id}: ${d.passed ? "PASS" : "FAIL"}`, d.notes ?? "Recorded via swarm_run_autonomous.");
    internals.emit(sw, "human_gate_decided", { gate_id: d.gate_id, passed: d.passed });
  }
}

function buildResult(
  sw: SwarmRecord,
  state: AutonomyState,
  guard: AutonomyCallGuard,
  budget: BudgetSnapshot,
  tracker?: BudgetTracker
): AutonomyResult {
  const tasks = Object.values(sw.tasks);
  const byStatus: Record<string, number> = {};
  for (const t of tasks) byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;
  const teams = Object.values(sw.teams);
  return {
    swarm_id: sw.swarm_id,
    status: state.status,
    phase: sw.phase,
    topology: {
      orchestrators: sw.orchestrator ? 1 : 0,
      team_leads: teams.filter((t) => t.lead).length,
      specialists: teams.reduce((acc, t) => acc + t.specialists.length, 0),
      teams: teams.length,
    },
    tasks: { total: tasks.length, by_status: byStatus },
    calls_by_tier: tierCallCounts(sw),
    total_model_calls: sw.call_logs.length,
    peak_concurrent_calls: guard.peakConcurrent,
    budget,
    ...(tracker
      ? { budget_exposure: tracker.getExposure(), budget_overspend: tracker.getOverspend() }
      : {}),
    integration_rounds: state.integration_rounds,
    rework_rounds: state.rework_rounds,
    escalations: state.escalations,
    pending_human_gates: pendingHumanGates(sw, state),
    gate_results: state.last_gate_results ?? sw.final?.gate_results ?? null,
    final: sw.final ?? null,
    open_issues: sw.blackboard.issues
      .filter((i) => i.status === "open")
      .map((i) => ({ severity: i.severity, source: i.source, summary: redactSecrets(i.summary) })),
    notes: [...state.notes, ...(sw.blackboard.plan?.adaptation_notes ?? [])],
  };
}

export { AUTONOMY_KV_KEY };
export type { AutonomyState, AutonomyStatus } from "./autonomy-runtime.js";
