export type Tier = "orchestrator" | "team_lead" | "specialist";
export type Complexity = "S" | "M" | "L" | "XL";
export type ModelSelectionMode = "static" | "assisted";
export type StructuredOutputCapability = "native_schema" | "json_mode" | "tool_forced" | "none";

export type SwarmPhase =
  | "INIT"
  | "CLASSIFY"
  | "PLAN"
  | "CONTRACT"
  | "SPAWN"
  | "EXECUTE"
  | "REVIEW"
  | "INTEGRATE"
  | "FINAL_GATE"
  | "DELIVER"
  | "TERMINATED";

export type JSONSchema = Record<string, unknown>;

export interface Capabilities {
  context_window: number;
  max_output_tokens: number;
  tool_calling: boolean;
  parallel_tool_calls: boolean;
  structured_output: StructuredOutputCapability;
  vision: boolean;
  streaming: boolean;
  system_prompt: "native" | "emulated";
  supports_stop_sequences: boolean;
  token_counting: "api" | "local_estimate" | "none";
}

export interface ModelParams {
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  stop?: string[];
  /** Google models and Claude Code only. Thinking is billed as output and counts towards max_tokens. */
  thinking_level?: "minimal" | "low" | "medium" | "high" | "xhigh";
}

export interface RateLimits {
  max_concurrent?: number;
  requests_per_minute?: number;
  tokens_per_minute?: number;
}

export interface ModelEntry {
  family?: string;
  alias?: string;
  provider: string;
  model?: string;
  api_key_env?: string | null;
  base_url?: string;
  params?: ModelParams;
  tags?: string[];
  cost_tier?: number; // 0..4
  context_window?: number;
  limits?: RateLimits;
  capabilities?: Partial<Capabilities>;
  in_pool?: boolean;
}

export interface ModelBindings {
  tiers: {
    orchestrator?: string;
    team_lead?: string;
    specialist: string;
  };
  teams?: Record<string, { team_lead?: string; specialist?: string }>;
  roles?: Record<string, string>;
}

export type ErrorCode =
  | "rate_limit"
  | "timeout"
  | "server_error"
  | "auth_error"
  | "model_not_found"
  | "context_exceeded"
  | "content_filtered"
  | "invalid_request"
  | "output_malformed"
  | "capability_missing"
  | "budget_exceeded"
  | "unknown";

export interface NormalizedError {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  retry_after_ms?: number;
  provider_status?: number;
}

export class SwarmAdapterError extends Error implements NormalizedError {
  /** Tokens the failed call used, if the provider said. */
  usage?: Usage;
  code: ErrorCode;
  retryable: boolean;
  retry_after_ms?: number;
  provider_status?: number;

  constructor(err: NormalizedError) {
    super(err.message);
    this.name = "SwarmAdapterError";
    this.code = err.code;
    this.retryable = err.retryable;
    this.retry_after_ms = err.retry_after_ms;
    this.provider_status = err.provider_status;
  }
}

export interface ToolDef {
  name: string;
  description: string;
  input_schema: JSONSchema;
}

export type Content =
  | { type: "text"; text: string }
  | { type: "image"; media_type: string; data_base64: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown>; signature?: string };

export type Message =
  | { role: "user"; content: Content[] }
  | { role: "assistant"; content: Content[] }
  | { role: "tool"; tool_call_id: string; content: Content[] };

export interface Attachment {
  name?: string;
  media_type: string;
  data_base64: string;
}

export interface NormalizedRequest {
  system: string;
  messages: Message[];
  tools?: ToolDef[];
  tool_choice?: "auto" | "none" | { name: string };
  response_format?: {
    type: "text" | "json";
    schema?: JSONSchema;
  };
  params?: ModelParams;
  attachments?: Attachment[];
}

export interface Usage {
  /** The whole prompt, cached or not. */
  input_tokens: number;
  output_tokens: number;
  /** Part of input_tokens the provider read from its cache. */
  cached_input_tokens?: number;
  /** Part of input_tokens written to the cache at a surcharge. */
  cache_write_tokens?: number;
  estimated?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** Opaque provider data that must be sent back with this call on the next turn. */
  signature?: string;
}

export interface NormalizedResponse {
  text: string;
  json?: unknown;
  tool_calls: ToolCall[];
  stop_reason: "end" | "max_tokens" | "tool_use" | "stop_sequence" | "error";
  usage: Usage;
  model_used: string;
  alias: string;
  provider: string;
  latency_ms: number;
  raw?: unknown;
}

export interface NormalizedChunk {
  delta_text?: string;
  done?: boolean;
  usage?: Usage;
}

export interface CallContext {
  onStreamProgress?: (chunks: number, bytes: number) => void;
  /** Tells the viewer whether this call waits for capacity or is running. */
  onActivity?: (state: "waiting" | "thinking") => void;
  swarm_id: string;
  agent_id: string;
  tier: Tier;
  team_id?: string;
  task_id?: string;
  timeout_ms: number;
  abort: AbortSignal;
  trace_id: string;
}

export interface ValidationResult {
  ok: boolean;
  error?: string;
}

export interface ProviderAdapter {
  readonly policy?: import("./adapters/policy.js").ProviderPolicy;
  readonly id: string;
  validate(entry: ModelEntry): Promise<ValidationResult>;
  capabilities(entry: ModelEntry): Capabilities;
  complete(req: NormalizedRequest, entry: ModelEntry, ctx: CallContext): Promise<NormalizedResponse>;
  stream?(req: NormalizedRequest, entry: ModelEntry, ctx: CallContext): AsyncIterable<NormalizedChunk>;
  countTokens?(req: NormalizedRequest, entry: ModelEntry): Promise<number>;
  mapError(err: unknown): NormalizedError;
}

export interface RetryPolicy {
  max_attempts_per_model: number;
  backoff_ms: number[];
  retry_on: ErrorCode[];
  switch_on: ErrorCode[];
}

export interface CostUnitRate {
  in: number;  // per 1k tokens
  out: number; // per 1k tokens
  /** Per 1k tokens read from the provider's cache. Defaults to `in`. */
  cached_in?: number;
}

export interface BudgetConfig {
  token_budget_total: number;
  cost_ceiling: number;
  per_provider?: Record<string, RateLimits>;
  cost_units?: Record<string, CostUnitRate>;
  /**
   * Opt-in conservative budget admission (default false). When true, every
   * provider call reserves its full worst case (prompt estimate +
   * worst_case_output_tokens) and is rejected unless that worst case fits
   * entirely in the remaining headroom; reservations never shrink. Requires
   * worst_case_output_tokens. Persisted in checkpoints and restored on resume.
   */
  conservative?: boolean;
  /**
   * Operator-declared per-call worst-case output tokens. Required when
   * conservative is true; must be a finite number >= 1 (fractional values are
   * rounded up). Only valid together with conservative: true. Usage beyond
   * this bound is still recorded truthfully and stops further spend, but
   * cannot be prevented a priori.
   */
  worst_case_output_tokens?: number;
}

export interface PromptAdapterConfig {
  append_system?: string;
  prepend_system?: string;
  max_examples?: number;
}

export interface SwarmLimits {
  communication?: boolean;
  messages_per_agent?: number;
  message_chars?: number;
  digest_chars?: number;
  answer_calls?: number;
  question_seconds?: number;
  /** Require explicit passing gate_results for non-human gates on manual merge. */
  require_gate_evidence?: boolean;
  max_teams: number;
  max_specialists_per_team: number;
  max_concurrent_specialists: number;
  review_batch_size?: number;
  max_review_rounds: number;
  token_budget_total: number;
  timeout_seconds_per_task: number;
  max_tool_iterations: number;
}

export interface PrivacyConfig {
  default_private?: boolean;
}

export type GatePolicy = "executable" | "executable_or_human";

export interface SwarmConfig {
  review_policy?: "different_agent" | "different_family";
  minimum_gate_trust?: GatePolicy;
  partial_delivery?: boolean;
  models: Record<string, ModelEntry>;
  model_bindings: ModelBindings;
  global_default?: string;
  host_model_fallback?: string;
  fallbacks?: Record<string, string[]>;
  retry?: Partial<RetryPolicy>;
  model_selection: ModelSelectionMode;
  model_pool?: string[];
  budgets?: Partial<BudgetConfig>;
  prompt_adapters?: Record<string, PromptAdapterConfig>;
  limits?: Partial<SwarmLimits>;
  privacy?: PrivacyConfig;
  /** False keeps every role on its bound model, even when another one carries the tag its profile suggests. */
  model_hints?: boolean;
  debug?: boolean;
  skip_validation_pings?: boolean;
}

export interface SpecialistTemplate {
  role_id: string;
  title: string;
  persona: string;
  skills: string[];
  typical_tasks: string[];
  outputs: string[];
  model_hint?: string;
  tool_allowlist?: string[];
  default_count?: number;
  min_count?: number;
  /** Exact count per size, instead of scaling default_count. */
  counts?: Partial<Record<Complexity, number>>;
}

export interface TeamTemplate {
  team_id: string;
  name: string;
  lead_title: string;
  lead_persona: string;
  mandate: string;
  specialists: SpecialistTemplate[];
  produces: string[];
  consumes: string[];
  optional: boolean;
  scale_rule: string;
  owns?: string[];
  does_not_own?: string[];
}

/**
 * A check the runtime performs itself. Its result decides the gate, whatever a
 * model claims. Commands are operator-configured names, never command lines.
 */
export interface SuiteReport {
  path: string;
  format: "junit" | "json";
  min_passed: number;
  max_failures?: number;
  max_skipped?: number;
}

export interface SuiteCounts {
  passed: number;
  failures: number;
  skipped: number;
  failing_tests: string[];
}

export type GateCheck =
  | { type: "command"; command: string; report?: SuiteReport }
  | { type: "file"; path: string; contains?: string; json?: boolean };

export interface GateEvidence {
  gate_id: string;
  check: GateCheck;
  passed: boolean;
  summary: string;
  exit_code?: number | null;
  suite?: SuiteCounts;
  output_excerpt?: string;
  /** Hash of the checked file. */
  sha256?: string;
  duration_ms: number;
  /** Identifies the work the check ran against. */
  fingerprint: string;
  checked_at: string;
}

/** What a gate result rests on. Verified human decisions and executable checks have distinct sources. */
export type GateTrust = "human_verified" | "executable" | "human_asserted" | "host_asserted" | "model_asserted" | "issue_scan" | "none";

export interface RubricScore {
  name: string;
  value: boolean | number;
  reason: string;
}

export interface GateResult {
  signed_decision?: string;
  approval_request?: string;
  approver?: { name: string; fingerprint: string; signed_at: string };
  scores?: RubricScore[];
  judge_alias?: string;
  gate_id: string;
  passed: boolean;
  notes?: string;
  trust?: GateTrust;
  evidence?: GateEvidence;
}

/** What a caller asks for. Omitted grants default to read-only access. */
export type ExecutionInput = Omit<SwarmExecution, "allow" | "required_gates"> & { allow?: Record<string, string[]>; required_gates?: AcceptanceGate[] };

/** Per-swarm opt-in to the server's operator-configured execution root. */
export interface SwarmExecution {
  pull_request?: { branch?: string };
  isolation?: "shared" | "task";
  /** Existing directory, relative to the execution root. */
  workspace: string;
  /** Tool names by role ID. "*" is the default for roles without an entry. */
  allow: Record<string, string[]>;
  /** Gates every plan for this swarm must keep. Each needs a check. */
  required_gates?: AcceptanceGate[];
}

export interface ToolLogEntry {
  timestamp: string;
  task_id: string;
  agent_id: string;
  attempt: number;
  tool: string;
  ok: boolean;
  duration_ms: number;
  /** Bounded and redacted. File contents are represented by size and hash. */
  detail: Record<string, unknown>;
}

export interface AcceptanceGate {
  rubric?: Array<{ name: string; max?: number; threshold?: number }>;
  teams?: string[];
  check?: GateCheck;
  gate_id: string;
  owner: "orchestrator" | "team_lead";
  criteria: string[];
  requires_human?: boolean;
  phase?: SwarmPhase;
}

export interface RoleProfile {
  profile_id: string;
  domain: string;
  description: string;
  keywords: string[];
  orchestrator_title: string;
  orchestrator_persona: string;
  team_templates: TeamTemplate[];
  cross_cutting_teams: TeamTemplate[];
  integration_order: string[];
  acceptance_gates: AcceptanceGate[];
  min_staffing?: Record<Complexity, { min_teams: number; min_specialists: number }>;
  builtin?: boolean;
}

export interface ContractField {
  name: string;
  type: string;
  required?: boolean;
  description?: string;
}

export interface InterfaceContract {
  contract_id: string;
  from_team: string;
  to_team: string;
  artifact: string;
  format: string;
  fields?: ContractField[];
  conventions?: Record<string, unknown>;
  due_phase?: number;
  version?: number;
}

export interface ContractChangeRequest {
  request_id: string;
  contract_id: string;
  proposed_by: string;
  reason: string;
  changes: Partial<InterfaceContract>;
  status: "pending" | "approved" | "rejected";
  decided_by?: string;
  decision_notes?: string;
  notified_teams: string[];
  created_at: string;
  decided_at?: string;
}

export interface PlannedSpecialistGroup {
  role_id: string;
  title?: string;
  count: number;
  model?: string; // only honored in model_selection: "assisted"
  task_seeds?: string[];
}

export interface PlannedTeam {
  team_id: string;
  name?: string;
  lead_title: string;
  lead_model?: string; // only honored in model_selection: "assisted"
  mandate: string;
  specialists: PlannedSpecialistGroup[];
  consumes: string[];
  produces: string[];
  optional?: boolean;
  owns?: string[];
  does_not_own?: string[];
  /** Profile team this one copies. It keeps that team's people, tool limits and gates. */
  like?: string;
  /** Teams whose accepted work this one needs before it starts. */
  after?: string[];
}

export interface DeliverableSpec {
  id: string;
  description: string;
  acceptance: string[];
}

export interface SwarmPlan {
  swarm_id: string;
  profile_id?: string;
  domain: string;
  complexity: Complexity;
  deliverables: DeliverableSpec[];
  teams: PlannedTeam[];
  contracts: InterfaceContract[];
  integration_order: string[];
  gates: AcceptanceGate[];
  style_guide: Record<string, unknown>;
  adaptation_notes?: string[];
}

export interface SpecialistEnvelope {
  updates?: unknown;
  status: "complete" | "blocked" | "partial";
  deliverable: Record<string, unknown>;
  assumptions: string[];
  needs: string[];
  self_check: {
    passed: boolean;
    notes: string;
  };
  actions?: Array<{ tool: string; args: Record<string, unknown> }>;
}

export interface ProducedBy {
  alias: string;
  provider: string;
  model_used: string;
  fallback_from?: string | null;
  degraded_review?: boolean;
  repaired?: boolean;
}

export interface TeamDeliverable {
  team_id: string;
  summary: string;
  artifacts: Array<{
    task_id: string;
    role_id: string;
    objective: string;
    deliverable: unknown;
    produced_by?: ProducedBy;
  }>;
  contract_compliance: Record<string, { compliant: boolean; notes?: string }>;
  known_issues: string[];
  handoff_notes: string;
  submitted_at: string;
}

export interface AgentInstance {
  agent_id: string;
  tier: Tier;
  team_id?: string;
  role_id: string;
  title: string;
  persona: string;
  skills: string[];
  model_hint?: string;
  assigned_model?: string;
  resolved_alias?: string;
  tool_allowlist: string[];
  system_prompt: string;
  review_prompt?: string;
  status: "idle" | "working" | "blocked" | "done" | "failed";
}

/** Workspace tools that a profile allows one role of one team. */
export interface ToolLimit { team_id: string; role_id: string; tools: string[] }

export interface TaskSpec {
  objective: string;
  inputs?: Record<string, unknown>;
  /** Items of the swarm's reference_material that the specialist gets, by position from 0. */
  reference_material?: number[];
  constraints?: string[];
  output_spec: string;
  output_schema?: JSONSchema;
  acceptance: string[];
  depends_on?: string[];
  model?: string; // task override alias
  private?: boolean;
  optional?: boolean;
  requires_vision?: boolean;
  attachments?: Attachment[];
}

export type TaskStatus =
  | "pending_deps"
  | "queued"
  | "running"
  | "awaiting_review"
  | "accepted"
  | "revision_requested"
  | "rejected"
  | "blocked"
  | "failed"
  | "frozen_budget";

export interface ReviewRecord {
  merge_conflicts?: string[];
  round: number;
  reviewer: string;
  identity?: "asserted" | "runtime";
  model_alias?: string | null;
  family?: string | null;
  independent?: boolean;
  different_family?: boolean;
  verdict: "accept" | "revise" | "reject";
  feedback: string[];
  timestamp: string;
}

/**
 * A versioned, accepted deliverable registered in the artifact registry.
 * Keyed by task_id; re-acceptance after revision bumps `version` while
 * preserving `artifact_id` and task identity.
 */
export interface ArtifactRecord {
  artifact_id: string;
  task_id: string;
  swarm_id: string;
  team_id: string;
  role_id: string;
  version: number;
  deliverable: unknown;
  produced_by?: ProducedBy;
  objective: string;
  accepted_at: string;
  /** "sha256:<hex>" of the serialized deliverable. Absent from older checkpoints. */
  content_ref?: string;
}

export interface TaskRecord {
  copy_id?: string;
  retired_copy?: string;
  /** Entries of this task before this position in tool_log belong to a private copy that was thrown away. */
  discarded_log?: number;
  pending_merge?: string;
  workspace_changes?: { paths: string[]; omitted: number; digest: string; merged_revision?: number;
    not_merged?: { count: number; paths: string[] }; untrusted_diff?: string };
  /** What the author changed with fs_write in a shared workspace, for its reviewers. Removed once accepted. */
  untrusted_diff?: string;
  unmerged?: boolean;
  questions?: string[];
  intent_id?: string;
  update_receipts?: string[];
  /** Updates from teams on the same kind of work that this attempt has received. */
  crew_updates?: number;
  authors?: Array<{ agent_id: string; alias: string; family: string | null; model_key: string }>;
  task_id: string;
  swarm_id: string;
  team_id: string;
  specialist_role: string;
  agent_id: string;
  spec: TaskSpec;
  status: TaskStatus;
  resolved_alias?: string;
  produced_by?: ProducedBy;
  envelope?: SpecialistEnvelope;
  raw_text?: string;
  error?: NormalizedError;
  review_rounds: number;
  reviews: ReviewRecord[];
  prompt_used?: string;
  created_at: string;
  updated_at: string;
  /** Version of the accepted artifact in the registry (set on acceptance). */
  artifact_version?: number;
  /** Number of provider executions started for this task (across revisions). */
  execution_attempts?: number;
  /** Latest lead revision feedback, replayed on the next execution. */
  revision_feedback?: string[];
  started_at?: string;
  completed_at?: string;
  /**
   * Set when restart recovery marks a task that was caught mid-execution
   * ("running") as failed-interrupted. The outcome of the interrupted call is
   * unknown, so retrying requires explicit consent (retry_interrupted) and
   * always preserves this task's identity.
   */
  interrupted_at?: string;
}

export interface TeamState {
  team_id: string;
  name: string;
  lead_title: string;
  mandate: string;
  optional: boolean;
  status: "planned" | "spawned" | "active" | "review" | "completed" | "stalled";
  lead?: AgentInstance;
  specialists: AgentInstance[];
  consumes: string[];
  produces: string[];
  owns: string[];
  does_not_own: string[];
  tasks: string[];
  deliverable?: TeamDeliverable;
}

/**
 * How a message's sender identity was established at the trust boundary.
 * - "runtime": sent in-process by the coordinator/autonomy runtime, with
 *   `from` bound to the actual executing agent (never caller-declared).
 * - "host_asserted": an external MCP caller claimed an agent identity on a
 *   host-driven swarm. Allowed for manual delegation, but NOT authenticated.
 * - "user": an external MCP caller sent as the user principal.
 */
export type SenderProvenance = "runtime" | "host_asserted" | "user";

/**
 * External (MCP) sender policy for host-driven swarms. "host_asserted"
 * (default) lets the host relay messages on behalf of agents (marked
 * host_asserted); "user_only" restricts external senders to `from: "user"`.
 * Autonomous swarms always refuse external agent impersonation regardless.
 */
export type ExternalMessagePolicy = "host_asserted" | "user_only";

export interface SwarmMessage {
  message_id: string;
  swarm_id: string;
  from: string; // agent_id or "orchestrator" or "user"
  from_tier: Tier | "user" | "system";
  from_team?: string;
  to: string; // agent_id, "orchestrator", "lead", "team:<id>" (lead), or "team:<id>:all" (explicit fanout)
  to_tier?: Tier | "team";
  to_team?: string;
  channel: "intra_team" | "lead_orchestrator" | "contract" | "system";
  contract_id?: string;
  subject?: string;
  body: string;
  timestamp: string;
  /** Trust-boundary evidence for the sender identity (absent on legacy records). */
  sender_provenance?: SenderProvenance;
  /** Links the per-recipient direct records of one explicit team broadcast. */
  broadcast_id?: string;
  /** Team scope of an explicit broadcast fanout. */
  broadcast_team?: string;
  /** Set when the addressed recipient consumes the message (scoped mailbox). */
  consumed_by?: string;
  consumed_at?: string;
}

export interface DecisionEntry {
  decision_id: string;
  timestamp: string;
  author: string;
  category: "classification" | "planning" | "contract" | "routing" | "conflict" | "gate" | "budget" | "system";
  summary: string;
  rationale: string;
  metadata?: Record<string, unknown>;
}

export interface IssueEntry {
  issue_id: string;
  timestamp: string;
  severity: "info" | "warning" | "error" | "blocker";
  source: string;
  summary: string;
  details?: string;
  status: "open" | "resolved";
}

export interface SwarmEvent {
  event_id: string;
  timestamp: string;
  swarm_id: string;
  type: string;
  payload: Record<string, unknown>;
}

export interface CallLogEntry {
  trace_id: string;
  swarm_id: string;
  agent_id: string;
  tier: Tier;
  team_id?: string;
  task_id?: string;
  alias: string;
  provider: string;
  model_used: string;
  attempt: number;
  fallback_from: string | null;
  usage: Usage;
  latency_ms: number;
  stop_reason: string;
  error: NormalizedError | null;
  cost_units: number;
  timestamp: string;
}

export interface Blackboard {
  plan?: SwarmPlan;
  contracts: Record<string, InterfaceContract>;
  contract_change_requests: ContractChangeRequest[];
  style_guide: Record<string, unknown>;
  decisions: DecisionEntry[];
  issues: IssueEntry[];
  messages: SwarmMessage[];
  kv: Record<string, unknown>;
}

export interface UsageBucket {
  input_tokens: number;
  output_tokens: number;
  /** Part of input_tokens read from the provider's cache. */
  cached_input_tokens?: number;
  total_tokens: number;
  cost_units: number;
  calls: number;
  errors: number;
  fallbacks: number;
}

export interface BudgetSnapshot {
  total_tokens: number;
  token_budget_total: number;
  token_pct: number;
  total_cost: number;
  cost_ceiling: number;
  cost_pct: number;
  warning_80_triggered: boolean;
  freeze_95_triggered: boolean;
  by_alias: Record<string, UsageBucket>;
  by_team: Record<string, UsageBucket>;
  by_tier: Record<string, UsageBucket>;
}

export interface PullRequestOutput {
  base: string;
  branch: string;
  problem?: string;
  commit?: string;
  title?: string;
  body?: string;
  commits?: string[];
  files?: number;
}

export interface FinalDeliverable {
  pull_request?: PullRequestOutput;
  /** Explicit verification report for opted-in early termination. */
  delivered?: boolean;
  partial?: boolean;
  missing_teams?: Array<{ team_id: string; reason: string }>;
  swarm_id: string;
  request: string;
  domain: string;
  complexity: Complexity;
  status: "delivered" | "partial_terminated";
  summary: string;
  integration_order: string[];
  team_deliverables: TeamDeliverable[];
  gate_results: GateResult[];
  known_issues: string[];
  usage: BudgetSnapshot;
  models_used: Record<string, { provider: string; model_used: string; calls: number }>;
  created_at: string;
}

export interface ClassificationResult {
  profile_id: string;
  domain: string;
  complexity: Complexity;
  deliverable_type: string;
  confidence: number;
  matched_keywords: string[];
  requires_meta_prompt: boolean;
  rationale: string;
}

export interface SwarmRecord {
  git_output?: { base: string; branch: string; tree?: string; pending?: string };
  updates?: import("./swarm/communication.js").Update[];
  /** Messages per specialist that were refused or cut. They use up its allowance. */
  message_refusals?: Record<string, number>;
  answer_calls?: number;
  swarm_id: string;
  request: string;
  phase: SwarmPhase;
  config: SwarmConfig;
  limits: SwarmLimits;
  classification: ClassificationResult;
  /** Trusted mission requirements at initialization, retained across profile changes. */
  plan_requirements?: {
    floor?: { min_teams: number; min_specialists: number };
    gates: AcceptanceGate[];
    /** The profile's tool limits, when it has any. An empty list is a role without one. */
    tool_limits?: ToolLimit[];
    /** The same for the profile that the plan names, recorded when the plan is accepted. */
    plan_tool_limits?: ToolLimit[];
  };
  reference_material: string[];
  constraints?: {
    max_teams?: number;
    token_budget_total?: number;
    must_include_teams?: string[];
    must_exclude_teams?: string[];
  };
  orchestrator?: AgentInstance;
  teams: Record<string, TeamState>;
  tasks: Record<string, TaskRecord>;
  blackboard: Blackboard;
  events: SwarmEvent[];
  call_logs: CallLogEntry[];
  /** Combined review of a host-driven swarm. Autonomous runs keep theirs in their own state. */
  change_review?: import("./swarm/change-review.js").ChangeReview;
  final?: FinalDeliverable;
  /** Explicit gate failures awaiting a superseding decision, including after recovery. */
  failed_gate_results?: FinalDeliverable["gate_results"];
  data_disclosure: Record<string, string[]>;
  created_at: string;
  updated_at: string;
  checkpoint_path?: string;
  /** Versioned registry of accepted deliverables, keyed by task_id. */
  artifacts?: Record<string, ArtifactRecord>;
  execution?: SwarmExecution;
  /** Counts file writes and commands, so older gate evidence can be recognized. */
  workspace_revision?: number;
  tool_log?: ToolLogEntry[];
  approval_challenges?: Record<string, { nonce: string; expires: number; digest: string }>;
  gate_evidence?: Record<string, GateEvidence>;
  /** Last persisted budget snapshot, used to restore accounting on recovery. */
  budget_snapshot?: BudgetSnapshot;
  /** Checkpoint schema version for validated restart recovery. */
  schema_version?: number;
  recovered_at?: string;
  /** External (MCP) sender policy; undefined behaves as "host_asserted". */
  message_policy?: ExternalMessagePolicy;
}
