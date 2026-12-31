import { TEAM_CHOICES_SCHEMA, type TeamChoice } from "../profiles/adjust.js";
import { brief } from "../prompts/assembler.js";
import crypto from "node:crypto";
import { planJsonSchema } from "./plan-schema.js";
import type {
  AcceptanceGate,
  ExecutionInput,
  GateResult,
  IssueEntry,
  JSONSchema,
  SwarmMessage,
  SwarmRecord,
  SwarmPlan,
  TaskRecord,
  Tier,
} from "../types.js";
import { SwarmAdapterError } from "../types.js";
import type { BudgetTracker, PipelineCallbacks } from "../routing/pipeline.js";
import { redactData, redactSecrets } from "../security.js";
import { artifactRef } from "../tools/specialist-tools.js";
import type { ExecutionRuntime } from "../tools/workspace.js";
import type { SwarmCoordinator } from "./coordinator.js";

/**
 * Narrow typed view of SwarmCoordinator internals used by the autonomous
 * runtime. The coordinator is owned by another workstream; this interface
 * mirrors its private surface (budgets/emit/checkpoint/logDecision/addIssue)
 * plus the optional resumeSwarm addition, without modifying it.
 */
export interface CoordinatorInternals {
  waitForPump(swarmId: string): Promise<void>;
  installPlan(plan: SwarmPlan, opts: { strict_staffing: boolean }, autonomous: true): ReturnType<SwarmCoordinator["submitPlan"]>;
  validatePlan(sw: SwarmRecord, plan: SwarmPlan, opts: { strict_staffing: boolean }, autonomous: true): unknown;
  autonomousOwners: Set<string>;
  executionFor(sw: SwarmRecord): ExecutionRuntime | undefined;
  finishDelivery(params: Parameters<SwarmCoordinator["mergeSwarm"]>[0], draft?: OrchestratorIntegrationDecision["pull_request"]): Promise<unknown>;
  completeTermination: SwarmCoordinator["terminateSwarm"];
  budgets: Map<string, BudgetTracker>;
  toolSignal(sw: SwarmRecord): AbortSignal;
  refreshDisclosure(sw: SwarmRecord): Record<string, string[]>;
  emit(sw: SwarmRecord, type: string, payload: Record<string, unknown>): void;
  acting(sw: SwarmRecord, agentId: string): PipelineCallbacks["onActivity"];
  checkpoint(sw: SwarmRecord): void;
  logDecision(
    sw: SwarmRecord,
    author: string,
    category: SwarmRecord["blackboard"]["decisions"][number]["category"],
    summary: string,
    rationale: string
  ): void;
  addIssue(
    sw: SwarmRecord,
    severity: IssueEntry["severity"],
    source: string,
    summary: string,
    details?: string
  ): void;
  runQueued?(swarmId: string): SwarmRecord | Promise<SwarmRecord>;
  resumeSwarm?(checkpointPath: string, opts?: { execution?: ExecutionInput; review_policy?: SwarmRecord["config"]["review_policy"]; minimum_gate_trust?: SwarmRecord["config"]["minimum_gate_trust"] }): SwarmRecord | Promise<SwarmRecord>;
}

export function getCoordinatorInternals(coordinator: SwarmCoordinator): CoordinatorInternals {
  return coordinator as unknown as CoordinatorInternals;
}

export type AutonomyStopKind = "call_cap" | "budget";

export class AutonomyLimitError extends Error {
  constructor(public readonly kind: AutonomyStopKind, message: string) {
    super(message);
    this.name = "AutonomyLimitError";
  }
}

/**
 * Optional admission controls for a guarded dispatch. Both bound ONLY the wait
 * for a concurrency slot (acquire), never the execution itself: once a slot is
 * acquired the call runs to completion and releases its slot in `finally`, so
 * cancelling can never orphan a running call or leak capacity. A guard may
 * carry run-wide defaults (constructor); per-dispatch options override them,
 * and a guard without defaults preserves the original unbounded, uncancellable
 * admission behavior.
 */
export interface AutonomyGuardOptions {
  /** Reject admission if this signal is (or becomes) aborted while queued. */
  abort?: AbortSignal;
  /** Reject admission if a slot is not acquired within this many milliseconds. */
  timeoutMs?: number;
}

/** Cancellation/timeout of admission mirrors the pipeline's abort convention. */
export class AdmissionCancelled extends SwarmAdapterError {}

function guardCancelledError(message: string): SwarmAdapterError {
  return new AdmissionCancelled({ code: "timeout", message, retryable: false });
}

interface GuardWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

/**
 * Runtime-wide admission control: one shared semaphore for every model call
 * the autonomy runtime initiates (all tiers), plus a hard cap on total calls.
 * Provider/model locks inside CallPipeline still apply underneath.
 *
 * Cap semantics — logical executions vs provider attempts: `admitted` counts
 * logical executions (one guarded dispatch: a reasoning call, a specialist
 * task, or a queued-task drain). Provider round-trips are attempts recorded
 * in sw.call_logs; retries, fallbacks, tool iterations and repairs inside one
 * logical execution add further round-trips there. Admission is refused once
 * EITHER counter reaches maxCalls, so the cap is exact for logical executions
 * and a floor for provider attempts: overshoot is bounded by the retry policy
 * and max_tool_iterations of the last admitted execution.
 *
 * `defaults` apply to every dispatch that does not override them per call
 * (e.g. an autonomous run wires the MCP request signal plus a queue wait
 * bounded by the swarm's task timeout). They bound admission only: an abort
 * rejects queued and future admissions, never a call already admitted.
 */
export class AutonomyCallGuard {
  private active = 0;
  private admitted = 0;
  private queue: GuardWaiter[] = [];
  public peakConcurrent = 0;

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxCalls: number,
    private readonly defaults?: AutonomyGuardOptions
  ) {}

  get activeCalls(): number {
    return this.active;
  }

  /** Logical executions admitted (guarded dispatches), not provider attempts. */
  get admittedCalls(): number {
    return this.admitted;
  }

  private acquire(opts?: AutonomyGuardOptions): Promise<void> {
    const signal = opts?.abort;
    if (signal?.aborted) {
      return Promise.reject(guardCancelledError("Aborted before acquiring an autonomous call slot."));
    }
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      this.peakConcurrent = Math.max(this.peakConcurrent, this.active);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: GuardWaiter = { resolve, reject, cleanup: () => {} };
      const cleanups: Array<() => void> = [];
      // Remove the waiter from the queue and tear down every listener/timer so
      // a cancelled admission leaves neither a phantom slot nor an orphaned
      // abort listener or pending timeout behind.
      const cancel = (err: Error): void => {
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) this.queue.splice(idx, 1);
        waiter.cleanup();
        reject(err);
      };
      if (signal) {
        const onAbort = (): void => cancel(guardCancelledError("Aborted while waiting for an autonomous call slot."));
        signal.addEventListener("abort", onAbort, { once: true });
        cleanups.push(() => signal.removeEventListener("abort", onAbort));
      }
      const timeoutMs = opts?.timeoutMs;
      if (timeoutMs !== undefined) {
        const timer = setTimeout(
          () => cancel(guardCancelledError(`Timed out after ${timeoutMs}ms waiting for an autonomous call slot.`)),
          timeoutMs
        );
        cleanups.push(() => clearTimeout(timer));
      }
      waiter.cleanup = () => {
        for (const c of cleanups) c();
      };
      this.queue.push(waiter);
    });
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      // Direct slot handoff: the slot transfers to the next waiter synchronously
      // and `active` stays unchanged, so a concurrent acquire() can never steal a
      // slot already promised to a queued waiter (no decrement-then-wake race).
      next.cleanup();
      next.resolve();
    } else {
      this.active = Math.max(0, this.active - 1);
    }
  }

  async run<T>(sw: SwarmRecord, fn: () => Promise<T>, opts?: AutonomyGuardOptions): Promise<T> {
    const effective: AutonomyGuardOptions | undefined =
      this.defaults || opts ? { ...this.defaults, ...opts } : undefined;
    if (effective?.abort?.aborted) {
      throw guardCancelledError("Aborted before autonomous call admission.");
    }
    // Check-and-increment is synchronous (no await between them): a concurrent
    // burst can never pass the cap before the first admission is recorded.
    // Rejecting here takes no concurrency slot, so there is nothing to leak.
    if (this.admitted >= this.maxCalls || sw.call_logs.length >= this.maxCalls) {
      throw new AutonomyLimitError(
        "call_cap",
        `Autonomous run reached max_model_calls (${this.maxCalls}): ${this.admitted} logical execution(s) admitted, ${sw.call_logs.length} provider attempt(s) logged.`
      );
    }
    this.admitted += 1;
    try {
      await this.acquire(effective);
    } catch (e) {
      // Cancelled/timed out while queued: the logical execution never ran, so
      // refund its admission instead of consuming the max_model_calls budget.
      this.admitted -= 1;
      throw e;
    }
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

// ---------------------------------------------------------------------------
// Mailboxes: messages are append-only on the blackboard; each reasoning agent
// keeps a consumption cursor so every message is delivered exactly once.
// ---------------------------------------------------------------------------

export function isAddressedTo(sw: SwarmRecord, msg: SwarmMessage, agentId: string): boolean {
  if (msg.to === agentId) return true;
  if (msg.to === "orchestrator" && sw.orchestrator?.agent_id === agentId) return true;
  if (msg.to.startsWith("team:")) {
    const teamId = msg.to.slice(5);
    return agentId === `${teamId}_lead`;
  }
  return false;
}

export function collectMail(
  sw: SwarmRecord,
  agentId: string,
  cursors: Record<string, number>
): SwarmMessage[] {
  const start = cursors[agentId] ?? 0;
  const out: SwarmMessage[] = [];
  for (let i = start; i < sw.blackboard.messages.length; i++) {
    const msg = sw.blackboard.messages[i];
    if (isAddressedTo(sw, msg, agentId)) out.push(msg);
  }
  return out;
}

/** Maximum addressed messages carried into one reasoning prompt (FIFO). */
export const MAIL_WINDOW_SIZE = 20;

/**
 * A bounded FIFO snapshot of a recipient's pending mail, captured BEFORE the
 * reasoning call so the acknowledgment can be tied to exactly what the model
 * saw. `messages` are the oldest addressed messages from the cursor (at most
 * `limit`); `endIndex` is the exclusive blackboard index just past the scanned
 * window, i.e. the furthest point the consumption cursor may safely advance.
 * Messages beyond the window (overflow) and any that arrive after the snapshot
 * (late arrivals during the awaited model call) sit at or after `endIndex` and
 * are preserved for subsequent calls.
 */
export interface MailWindow {
  messages: SwarmMessage[];
  endIndex: number;
}

export function collectMailWindow(
  sw: SwarmRecord,
  agentId: string,
  cursors: Record<string, number>,
  limit: number = MAIL_WINDOW_SIZE
): MailWindow {
  const start = cursors[agentId] ?? 0;
  const messages: SwarmMessage[] = [];
  let endIndex = start;
  for (let i = start; i < sw.blackboard.messages.length; i++) {
    const msg = sw.blackboard.messages[i];
    if (isAddressedTo(sw, msg, agentId)) {
      if (messages.length >= limit) break;
      messages.push(msg);
    }
    endIndex = i + 1;
  }
  return { messages, endIndex };
}

/**
 * Record delivery evidence and advance the recipient's consumption cursor.
 *
 * When a `window` (the bounded FIFO snapshot actually placed in the reasoning
 * prompt) is supplied, ONLY the messages in that snapshot are acknowledged:
 * consumed_by/consumed_at on each message plus a `message_consumed` event,
 * matching the coordinator's specialist mailbox receipts (consumeMessages) so
 * the viewer renders lead and orchestrator deliveries as consumed. The cursor
 * advances to the window's `endIndex` (never backwards), leaving overflow and
 * late-arriving messages pending for subsequent calls. Callers must invoke this
 * only after the reasoning call succeeds, so a failed call never produces a
 * receipt for mail the model never saw.
 *
 * Messages already consumed by a recipient are never re-stamped or re-emitted
 * (no double consumption); they still count as delivered to this round.
 *
 * The legacy three-argument form (no window) drains every addressed message
 * from the cursor to the end of the blackboard. It is retained for direct
 * callers that affirm the whole remainder was delivered; the autonomous runtime
 * always passes the prompt window so acknowledgments stay proof-bound.
 */
export function markMailConsumed(
  sw: SwarmRecord,
  agentId: string,
  cursors: Record<string, number>,
  window?: MailWindow
): number {
  const now = new Date().toISOString();
  let consumed = 0;
  let recorded = false;
  const stamp = (msg: SwarmMessage): void => {
    consumed += 1;
    if (msg.consumed_by) return;
    msg.consumed_by = agentId;
    msg.consumed_at = now;
    recorded = true;
    // Same event shape as SwarmCoordinator.emit, so viewer evidence matches.
    sw.events.push({
      event_id: `evt_${crypto.randomUUID().slice(0, 8)}`,
      timestamp: now,
      swarm_id: sw.swarm_id,
      type: "message_consumed",
      payload: { message_id: msg.message_id, agent_id: agentId, from: msg.from },
    });
  };

  if (window) {
    for (const msg of window.messages) stamp(msg);
    cursors[agentId] = Math.max(cursors[agentId] ?? 0, window.endIndex);
  } else {
    const start = cursors[agentId] ?? 0;
    for (let i = start; i < sw.blackboard.messages.length; i++) {
      const msg = sw.blackboard.messages[i];
      if (!isAddressedTo(sw, msg, agentId)) continue;
      stamp(msg);
    }
    cursors[agentId] = sw.blackboard.messages.length;
  }
  if (recorded) sw.updated_at = now;
  return consumed;
}

export function mailContext(messages: SwarmMessage[]): Array<Record<string, unknown>> {
  // FIFO bound: the oldest messages first, so overflow beyond the window is
  // delivered in later rounds rather than silently dropped (the previous
  // slice(-20) kept only the newest and stranded the oldest).
  return messages.slice(0, MAIL_WINDOW_SIZE).map((m) => ({
    message_id: m.message_id,
    from: m.from,
    channel: m.channel,
    subject: m.subject ?? null,
    body: redactSecrets(m.body).slice(0, 600),
  }));
}

// ---------------------------------------------------------------------------
// Upstream artifact propagation
// ---------------------------------------------------------------------------

const MAX_UPSTREAM_ARTIFACTS_PER_TEAM = 4;
const MAX_TOTAL_UPSTREAM_ARTIFACTS = 8;
const MAX_ARTIFACT_CHARS = 2000;

/** Long deliverables become a preview plus a reference that artifact_read can resolve. */
export function boundedDeliverable(value: unknown, max = MAX_ARTIFACT_CHARS): unknown {
  const safe = redactData(value);
  const text = JSON.stringify(safe ?? null);
  if (text.length <= max) return safe;
  return { truncated: true, preview: text.slice(0, max), total_chars: text.length, artifact_ref: artifactRef(value) };
}

/** Accepted deliverables from contract-paired upstream teams, for lead context. */
export function collectUpstreamArtifacts(
  sw: SwarmRecord,
  teamId: string,
  /** Characters shared by all of them, for prompts that many specialists get. */
  room = Infinity
): Record<string, Array<Record<string, unknown>>> {
  const out: Record<string, Array<Record<string, unknown>>> = {};
  const sourceTeams = new Set(
    Object.values(sw.blackboard.contracts)
      .filter((c) => c.to_team === teamId)
      .map((c) => c.from_team)
  );
  let total = 0;
  for (const from of sourceTeams) {
    if (total >= MAX_TOTAL_UPSTREAM_ARTIFACTS) break;
    const accepted = Object.values(sw.tasks)
      .filter((t) => t.team_id === from && t.status === "accepted" && (!t.spec.private || sw.config.privacy?.default_private) && t.envelope)
      .slice(-Math.min(MAX_UPSTREAM_ARTIFACTS_PER_TEAM, MAX_TOTAL_UPSTREAM_ARTIFACTS - total));
    if (accepted.length === 0) continue;
    out[from] = accepted.map((t) => ({
      task_id: t.task_id,
      objective: brief(t.spec.objective, 200),
      deliverable: boundedDeliverable(t.envelope!.deliverable),
    }));
    total += accepted.length;
  }
  if (room < total * MAX_ARTIFACT_CHARS) {
    for (const item of Object.values(out).flat()) {
      item.deliverable = boundedDeliverable(sw.tasks[item.task_id as string].envelope!.deliverable, Math.floor(room / total));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Queued work uses the coordinator's normal execution and communication path.
export async function runQueuedTasks(
  coordinator: SwarmCoordinator,
  sw: SwarmRecord,
  guard: AutonomyCallGuard
): Promise<number> {
  const queued = Object.values(sw.tasks).filter((t) => t.status === "queued");
  if (!queued.length) return 0;
  await guard.run(sw, () => coordinator.runQueued(sw.swarm_id));
  return queued.length;
}

// ---------------------------------------------------------------------------
// Structured decision schemas for tier reasoning calls (validated by Ajv in
// CallPipeline after every structured-output strategy rank).
// ---------------------------------------------------------------------------

const MESSAGE_SCHEMA: JSONSchema = {
  type: "object",
  properties: {
    to: { type: "string" },
    body: { type: "string" },
    subject: { type: "string" },
  },
  required: ["to", "body"],
};

export const ORCHESTRATOR_PLAN_SCHEMA: JSONSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["approve_suggested", "adjust_suggested", "submit_plan", "abort"] },
    teams: TEAM_CHOICES_SCHEMA,
    plan: planJsonSchema,
    rationale: { type: "string" },
    messages: { type: "array", items: MESSAGE_SCHEMA },
  },
  required: ["action", "rationale"],
  if: { properties: { action: { const: "submit_plan" } } },
  then: { required: ["plan"] },
};

/** With a suggested plan to copy, its shape needs no second description. The server still checks every field of a plan. */
export const ADJUST_PLAN_SCHEMA: JSONSchema = {
  ...ORCHESTRATOR_PLAN_SCHEMA,
  properties: { ...ORCHESTRATOR_PLAN_SCHEMA.properties as Record<string, unknown>, plan: { type: "object" } },
};

export const LEAD_TASKS_SCHEMA: JSONSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["dispatch_tasks", "request_input", "escalate", "complete", "resolve_blocked"] },
    resolution: {
      type: "object",
      properties: {
        task_id: { type: "string", minLength: 1 },
        guidance: { type: "string", minLength: 1, maxLength: 2000 },
      },
      required: ["task_id", "guidance"],
    },
    tasks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          specialist_role: { type: "string", minLength: 1 },
          agent_id: { type: "string" },
          objective: { type: "string", minLength: 1 },
          output_spec: { type: "string" },
          acceptance: { type: "array", items: { type: "string" } },
          inputs: { type: "object" },
          files: { type: "array", items: { type: "string" } },
          reference_material: { type: "array", items: { type: "integer", minimum: 0 } },
          constraints: { type: "array", items: { type: "string" } },
          depends_on_local: { type: "array", items: { type: "integer", minimum: 0 } },
          depends_on: { type: "array", items: { type: "string" } },
          optional: { type: "boolean" },
        },
        required: ["specialist_role", "objective", "output_spec", "acceptance"],
      },
    },
    messages: { type: "array", items: MESSAGE_SCHEMA },
    rationale: { type: "string" },
  },
  required: ["action", "rationale"],
  if: { properties: { action: { const: "dispatch_tasks" } } },
  then: { required: ["tasks"], properties: { tasks: { type: "array", minItems: 1 } } },
  else: { properties: { tasks: { type: "array", maxItems: 0 } } },
};

export const LEAD_REVIEW_SCHEMA: JSONSchema = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["accept", "revise", "reject"] },
    feedback: { type: "array", items: { type: "string" } },
    rationale: { type: "string" },
  },
  required: ["verdict", "feedback", "rationale"],
};

export const ORCHESTRATOR_INTEGRATION_SCHEMA: JSONSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["deliver", "rework", "escalate_human", "terminate"] },
    gate_results: {
      type: "array",
      items: {
        type: "object",
        properties: {
          gate_id: { type: "string" },
          passed: { type: "boolean" },
          notes: { type: "string" },
        },
        required: ["gate_id", "passed"],
      },
    },
    rework: {
      type: "array",
      items: {
        type: "object",
        properties: {
          team_id: { type: "string" },
          instruction: { type: "string" },
        },
        required: ["team_id", "instruction"],
      },
    },
    summary: { type: "string" },
    rationale: { type: "string" },
    messages: { type: "array", items: MESSAGE_SCHEMA },
  },
  required: ["action", "rationale"],
  if: { properties: { action: { const: "rework" } } },
  then: { required: ["rework"], properties: { rework: { type: "array", minItems: 1 } } },
  else: { properties: { rework: { type: "array", maxItems: 0 } } },
};

export const PR_INTEGRATION_SCHEMA: JSONSchema = {
  ...ORCHESTRATOR_INTEGRATION_SCHEMA,
  properties: {
    ...ORCHESTRATOR_INTEGRATION_SCHEMA.properties as Record<string, unknown>,
    pull_request: { type: "object", properties: { title: { type: "string" }, summary: { type: "string" } } },
  },
};

export interface OrchestratorPlanDecision {
  action: "approve_suggested" | "adjust_suggested" | "submit_plan" | "abort";
  teams?: TeamChoice[];
  plan?: Record<string, unknown>;
  rationale: string;
  messages?: Array<{ to: string; body: string; subject?: string }>;
}

export interface LeadTask {
  specialist_role: string;
  agent_id?: string;
  objective: string;
  output_spec: string;
  acceptance: string[];
  inputs?: Record<string, unknown>;
  /** Files to read or change. Stored as inputs.files. */
  files?: string[];
  reference_material?: number[];
  constraints?: string[];
  depends_on_local?: number[];
  depends_on?: string[];
  optional?: boolean;
}

export interface LeadTasksDecision {
  action: "dispatch_tasks" | "request_input" | "escalate" | "complete" | "resolve_blocked";
  resolution?: { task_id: string; guidance: string };
  tasks?: LeadTask[];
  messages?: Array<{ to: string; body: string; subject?: string }>;
  rationale: string;
}

export interface LeadReviewDecision {
  verdict: "accept" | "revise" | "reject";
  feedback: string[];
  poor_messages?: string[];
  rationale: string;
}

export interface OrchestratorIntegrationDecision {
  pull_request?: { title?: string; summary?: string };
  action: "deliver" | "rework" | "escalate_human" | "terminate";
  gate_results?: Array<{ gate_id: string; passed: boolean; notes?: string }>;
  rework?: Array<{ team_id: string; instruction: string }>;
  summary?: string;
  rationale: string;
  messages?: Array<{ to: string; body: string; subject?: string }>;
}

// ---------------------------------------------------------------------------
// Persisted runtime state (blackboard kv) so a run can continue after a pause
// (human gates) or a checkpoint resume without duplicating accepted work.
// ---------------------------------------------------------------------------

export const AUTONOMY_KV_KEY = "autonomy";

export type AutonomyStatus =
  | "running"
  | "delivered"
  | "awaiting_human"
  | "terminated"
  | "failed"
  | "budget_exhausted"
  | "call_cap_reached";

export interface AutonomyState {
  change_review?: import("./change-review.js").ChangeReview;
  version: 1;
  status: AutonomyStatus;
  integration_rounds: number;
  rework_rounds: number;
  lead_rounds: Record<string, number>;
  decision_attempts?: Record<string, { count: number; batchIds?: string[]; rework?: boolean; feedback?: string; reason?: string }>;
  decision_retries?: number;
  /** Absent from older v1 checkpoints. Counts survive rework and resume. */
  recovery_attempts?: Record<string, number>;
  /** Leads waiting for upstream work after a follow-up asked for input, with the accepted work and mail they had seen. */
  lead_waits?: Record<string, { seen: string; reason: string; mail_end: number }>;
  pending_rework?: string[];
  /** Each request owns fresh task IDs allocated by the responding lead batch. */
  rework_requests?: Array<{
    team_id: string;
    instruction: string;
    round: number;
    first_index: number;
    task_ids: string[];
  }>;
  lead_plans: Record<string, LeadTask[]>;
  lead_dispatched: Record<string, number[]>;
  /** Plan indices from batches that said which upstream work each task needs. */
  chose_upstream?: Record<string, number[]>;
  lead_task_ids: Record<string, Array<string | null>>;
  mailbox_cursors: Record<string, number>;
  /** Teams grow only when this is false. Older checkpoints don't have it, and keep the teams they planned with. */
  fixed_staffing?: boolean;
  human_gates: Record<string, { signed_decision?: string; passed: boolean; notes?: string; rework_round?: number }>;
  escalations: Array<{ team_id: string; task_id?: string; reason: string }>;
  rubric_results?: { fingerprint: string; results: GateResult[] };
  last_gate_results?: GateResult[];
  gate_fingerprint?: string;
  notes: string[];
  started_at: string;
  /** Redacted cause of the last unsuccessful stop. Cleared when a run continues. */
  failure_reason?: string;
  /** Server-written version of failure_reason, without model or provider text. */
  failure_summary?: string;
}

export function freshAutonomyState(): AutonomyState {
  return {
    version: 1,
    status: "running",
    integration_rounds: 0,
    rework_rounds: 0,
    lead_rounds: {},
    lead_plans: {},
    lead_dispatched: {},
    lead_task_ids: {},
    mailbox_cursors: {},
    human_gates: {},
    escalations: [],
    notes: [],
    started_at: new Date().toISOString(),
  };
}

export function getAutonomyState(sw: SwarmRecord): AutonomyState | undefined {
  const raw = sw.blackboard.kv[AUTONOMY_KV_KEY];
  if (!raw || typeof raw !== "object") return undefined;
  const state = raw as AutonomyState;
  return state.version === 1 ? state : undefined;
}

export function saveAutonomyState(
  sw: SwarmRecord,
  state: AutonomyState,
  internals: CoordinatorInternals
): void {
  sw.blackboard.kv[AUTONOMY_KV_KEY] = state;
  sw.updated_at = new Date().toISOString();
  internals.checkpoint(sw);
}

export function pendingHumanGates(sw: SwarmRecord, state: AutonomyState): AcceptanceGate[] {
  const gates = sw.blackboard.plan?.gates ?? [];
  return gates.filter((g) => g.requires_human && state.human_gates[g.gate_id] === undefined);
}

export function tierCallCounts(sw: SwarmRecord): Record<Tier, number> {
  const counts: Record<Tier, number> = { orchestrator: 0, team_lead: 0, specialist: 0 };
  for (const log of sw.call_logs) counts[log.tier] += 1;
  return counts;
}
