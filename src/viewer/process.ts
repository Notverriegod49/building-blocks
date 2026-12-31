import { toolTarget, type Activities, type ActivityState } from "../swarm/activity.js";
import { distinct } from "../swarm/defects.js";
import type { ReviewPart } from "../swarm/change-review.js";
import type { SwarmRecord } from "../types.js";

/**
 * Where a swarm stands and who is working right now, including the reviewers and
 * checks that belong to no team. Shared by the server and the viewer page, so it
 * imports only files without imports of their own. Reads only what the runtime recorded.
 */
export type StageState = "waiting" | "active" | "done" | "bad";
export interface Stage { id: string; label: string; state: StageState; done: number; total: number; detail?: string }
export interface Reviewer {
  id: string; title: string; pass: string; state: StageState; done: number; total: number; working: number;
  blocking: number; minor: number; alias?: string; provider?: string; model?: string;
}
export interface Working { id: string; agent_id?: string; task_id?: string; title: string; doing: string; alias?: string; provider?: string; model?: string; since?: string;
  /** What it does this moment. Without a state, `tool` is the last one that finished. `steps` counts finished tool calls. */
  state?: ActivityState; tool?: string; target?: string; steps?: number }
export interface ProcessView {
  stages: Stage[];
  reviewers: Reviewer[];
  /** Pieces of the combined review, with the review node that each belongs to. */
  parts: Array<ReviewPart & { node: string }>;
  findings: Array<{ node: string; task_id: string; file: string; line: number; severity: string; claim: string }>;
  working: Working[];
  /** Reviewer agent IDs, including earlier rounds, to the review node that shows them. */
  nodes: Record<string, string>;
  /** The process that ran this swarm is gone, so nothing can be working. */
  not_running?: boolean;
}

const TITLES: Record<string, string> = {
  all: "Combined review",  team: "Team consistency review", correctness: "Correctness review", security: "Security review",
  tests: "Test review", consistency: "Consistency review", change: "Combined review",
};
const DOING: Record<string, string> = {
  PLAN: "Planning the teams", DECOMPOSE: "Splitting the work into tasks", REVIEW: "Reviewing a task", REVIEW_BATCH: "Reviewing tasks",
  INTEGRATE: "Deciding whether the work is ready", RUBRIC: "Scoring the quality checks",
};
const nodeId = (pass: string) => "review:" + pass;
const last = <T>(list: T[], test: (item: T) => boolean) => [...list].reverse().find(test);
const named = (files: string[]) => files[0] + (files.length > 1 ? ` and ${files.length - 1} more` : "");

/** Accepts older and partial checkpoints, so any field can be missing. */
export function processView(record: unknown, activities?: Activities): ProcessView {
  const sw = record as Partial<SwarmRecord> & { not_running?: boolean };
  const tasks = Object.values(sw.tasks ?? {}), teams = Object.values(sw.teams ?? {});
  const events = sw.events ?? [], calls = sw.call_logs ?? [];
  const auto = sw.blackboard?.kv?.autonomy as Partial<import("../swarm/autonomy-runtime.js").AutonomyState> | undefined;
  const change = auto?.change_review ?? sw.change_review;
  const over = sw.phase === "DELIVER" || sw.phase === "TERMINATED";
  const waitsForUser = auto?.status === "awaiting_human";
  const gone = Boolean(sw.not_running) && !over;
  const stopped = over || gone || (auto?.status !== undefined && auto.status !== "running");
  const model = (alias?: string) => {
    const entry = alias === undefined ? undefined : sw.config?.models?.[alias];
    return { alias, provider: entry?.provider ?? alias, model: entry?.model ?? alias };
  };

  // ---- Who is working ----
  const agents = new Map([sw.orchestrator, ...teams.flatMap(team => [team.lead, ...(team.specialists ?? [])])]
    .flatMap(agent => agent ? [[agent.agent_id, agent.title] as const] : []));
  const parts = (change?.parts ?? []).map(part => ({ ...part, node: nodeId(part.pass) }));
  const byReviewer = new Map(parts.map(part => [part.reviewer, part]));
  // The last decision each agent asked for. Entries go away when it is made.
  const decisions = new Map<string, { kind: string; about?: string; count: number }>();
  for (const [key, attempt] of Object.entries(auto?.decision_attempts ?? {})) {
    try {
      const [agent, kind, about] = JSON.parse(key);
      if (attempt.count) decisions.set(agent, { kind, about, count: attempt.batchIds?.length ?? 1 });
    } catch { /* Not a decision key. */ }
  }
  const working: Working[] = [];
  const reads = (part: ReviewPart) => part.status === "checking" ? `Double-checking ${part.findings} findings in ${named(part.files)}` : `Reading ${named(part.files)}`;
  if (!stopped) {
    // A call or check that was open when the server stopped never gets a result.
    const from = events.map(event => event.type === "swarm_recovered" || event.type === "autonomy_started").lastIndexOf(true), recent = events.slice(from + 1);
    // A fallback model keeps the trace ID and starts again at attempt 1.
    const callKey = (call: { trace_id?: string; alias?: string; attempt?: number }) => `${call.trace_id}:${call.alias}:${call.attempt ?? 1}`;
    const settled = new Set(calls.map(callKey));
    // Reviewers outside the server have taken a brief and not answered yet.
    const resumed = events[from]?.timestamp ?? "";
    for (const review of change?.open ?? []) {
      const part = byReviewer.get(review.reviewer);
      if (!part || !review.taken_at || review.taken_at < resumed) continue;
      working.push({ id: nodeId(part.pass), agent_id: review.reviewer, title: TITLES[part.pass] ?? part.pass, doing: reads(part), model: review.by, since: review.taken_at });
    }
    for (const event of recent) {
      const p = event.payload as { trace_id?: string; agent_id?: string; task_id?: string; alias?: string; attempt?: number };
      if (event.type !== "model_call_started" || !p?.agent_id || settled.has(callKey(p))) continue;
      const part = byReviewer.get(p.agent_id), decision = decisions.get(p.agent_id), task = sw.tasks?.[p.task_id ?? decision?.about ?? ""];
      const pass = part?.pass ?? change?.reviewers?.[p.agent_id] ?? (p.agent_id.startsWith("change_reviewer_") ? "change" : undefined);
      let doing = "Working";
      if (part) doing = reads(part);
      else if (pass) doing = "Reviewing the combined work";
      else if (p.task_id) doing = task?.spec?.objective ?? doing;
      else if (decision?.kind === "REVIEW" && task) doing = `Reviewing: ${task.spec?.objective}`;
      else if (decision?.kind === "REVIEW_BATCH") doing = `Reviewing ${decision.count} tasks`;
      else if (decision) doing = DOING[decision.kind] ?? doing;
      const reviews = decision?.kind === "REVIEW" || decision?.kind === "REVIEW_BATCH";
      working.push({ id: pass ? nodeId(pass) : reviews ? nodeId("tasks") : p.agent_id, agent_id: p.agent_id, task_id: p.task_id,
        title: pass ? TITLES[pass] ?? pass : agents.get(p.agent_id) ?? p.agent_id, doing, ...model(p.alias), since: event.timestamp });
    }
    // Between two model calls a specialist runs its tools.
    const calling = new Set(working.map(item => item.task_id));
    for (const task of tasks) {
      if (task.status === "running" && !calling.has(task.task_id)) {
        working.push({ id: task.agent_id, agent_id: task.agent_id, task_id: task.task_id, title: agents.get(task.agent_id) ?? task.agent_id,
          doing: task.spec?.objective ?? "Working", ...model(task.resolved_alias) });
      }
    }
    const checking = last(recent, event => ["gate_check_started", "gate_checked", "gate_check_stopped"].includes(event.type));
    if (checking?.type === "gate_check_started") {
      working.push({ id: nodeId("checks"), title: "Final checks", doing: "Running " + ((checking.payload.gates as string[] | undefined) ?? []).join(", "), since: checking.timestamp });
    }
  }
  if (working.length) {
    const log = new Map<string, { steps: number; tool: string; target: string }>();
    for (const { task_id, attempt, tool, detail } of sw.tool_log ?? []) {
      if (sw.tasks?.[task_id]?.status !== "running" || attempt !== (sw.tasks[task_id].execution_attempts ?? 1) || detail?.given) continue;
      log.set(task_id, { steps: (log.get(task_id)?.steps ?? 0) + 1, tool, target: toolTarget(detail) });
    }
    for (const item of working) {
      const now = activities?.get(item.agent_id ?? ""), before = log.get(item.task_id ?? "");
      if (now) Object.assign(item, now, { steps: before?.steps, since: now.state === "tool" ? now.since : item.since ?? now.since });
      else if (before) Object.assign(item, before);
    }
  }
  // The record keeps the last status of a piece whose reader is gone.
  const reading = new Set(working.map(item => item.agent_id));
  for (const part of parts) if ((part.status === "reading" || part.status === "checking") && !reading.has(part.reviewer)) part.status = "waiting";
  const busy = (id: string) => working.filter(item => item.id === id);

  // ---- Reviewers ----
  const reviewers: Reviewer[] = [];
  const accepted = tasks.filter(task => task.status === "accepted").length;
  const settle = (total: number, done: number, active: number, bad = false): StageState =>
    active && !stopped ? "active" : bad ? "bad" : total > 0 && done >= total ? "done" : "waiting";
  if (tasks.length) {
    const review = tasks.flatMap(task => task.reviews ?? []).sort((a, b) => a.timestamp < b.timestamp ? -1 : 1).at(-1) as { model_alias?: string } | undefined;
    const now = busy(nodeId("tasks"));
    reviewers.push({ id: nodeId("tasks"), title: "Task reviews", pass: "tasks", done: accepted, total: tasks.length, working: now.length,
      state: settle(tasks.length, accepted, now.length), blocking: 0, minor: 0, ...model(now[0]?.alias ?? review?.model_alias) });
  }
  const nodes: Record<string, string> = {};
  for (const [agent, pass] of Object.entries(change?.reviewers ?? {})) nodes[agent] = nodeId(pass);
  const findings: ProcessView["findings"] = [];
  let reviewed = 0, pieces = 0;
  if (change) {
    // Checkpoints from before parts were recorded still say how many answers they hold.
    const known = change.parts !== undefined || !calls.some(call => call.agent_id?.startsWith("change_reviewer_"));
    const groups = Object.entries(change.layout ?? {}).reduce((sum, [scope, list]) => sum + list.length * (scope === "change" ? change.passes?.length ?? 1 : 1), 0);
    const answered = Object.keys(change.cache ?? {}).filter(key => !/-(open|confirmed)$/.test(key)).length;
    for (const pass of known ? [change.single ? "all" : "team", ...change.passes ?? []] : ["change"]) {
      const id = nodeId(pass), mine = parts.filter(part => part.pass === pass), now = busy(id);
      const found = (change.findings ?? []).filter(finding => !known || finding.pass === pass);
      const total = known ? mine.length : groups, done = known ? mine.filter(part => part.status === "done" || part.status === "failed").length : Math.min(groups, answered);
      const blocking = found.filter(finding => finding.severity !== "minor").length;
      const call = last(calls, entry => entry.agent_id !== undefined && !entry.error &&
        (known ? nodes[entry.agent_id] === id : entry.agent_id.startsWith("change_reviewer_")));
      reviewers.push({ id, title: TITLES[pass] ?? pass, pass, done, total, working: now.length, blocking, minor: found.length - blocking,
        state: settle(total, done, now.length, blocking > 0), ...(call && !now.length
          ? { alias: call.alias, provider: call.provider, model: call.model_used } : now[0]?.alias ? model(now[0].alias) : { model: now[0]?.model ?? last(mine, part => part.by !== undefined)?.by }) });
      for (const { task_id, file, line, severity, claim } of found) findings.push({ node: id, task_id, file, line, severity, claim });
      reviewed += done;
      pieces += total;
    }
    if (!known) for (const call of calls) if (call.agent_id?.startsWith("change_reviewer_")) nodes[call.agent_id] = nodeId("change");
  }

  // ---- Stages ----
  const plan = sw.blackboard?.plan, gates = plan?.gates ?? [];
  const results = new Map<string, boolean>();
  for (const [id, evidence] of Object.entries(sw.gate_evidence ?? {})) results.set(id, evidence.passed);
  // A run that stopped early lists its gates as not passed, although nothing checked them.
  for (const result of (sw.final?.status === "partial_terminated" ? undefined : sw.final?.gate_results) ?? auto?.last_gate_results ?? []) results.set(result.gate_id, result.passed);
  // A gate that waits for the user's answer is listed as not passed too.
  if (!sw.final && waitsForUser) for (const { gate_id, requires_human } of gates) {
    if (requires_human && !auto?.human_gates?.[gate_id] && sw.gate_evidence?.[gate_id]?.passed !== false) results.delete(gate_id);
  }
  const passed = gates.filter(gate => results.get(gate.gate_id)).length, failed = gates.filter(gate => results.get(gate.gate_id) === false).length;
  const built = tasks.filter(task => task.status === "accepted" || task.status === "awaiting_review").length;
  const stuck = tasks.filter(task => ["failed", "blocked", "rejected"].includes(task.status)).length;
  const blocking = distinct(change?.findings ?? []).filter(finding => finding.severity !== "minor").length;
  const started = Boolean(plan) || teams.length > 0;
  const reviewing = working.some(item => item.id.startsWith("review:") && item.id !== nodeId("tasks") && item.id !== nodeId("checks"));
  const deciding = busy(nodeId("checks")).length > 0 || working.some(item => ["INTEGRATE", "RUBRIC"].includes(decisions.get(item.agent_id ?? "")?.kind ?? ""));
  const delivered = sw.final?.status === "delivered";
  const stages: Stage[] = [
    { id: "plan", label: "Plan", state: started ? "done" : stopped ? "bad" : "active", done: started ? 1 : 0, total: 1 },
    { id: "build", label: "Build", done: built, total: tasks.length, detail: stuck ? `${stuck} stuck` : undefined,
      state: settle(tasks.length, built, tasks.some(task => task.status === "running") ? 1 : 0, stuck > 0) },
    { id: "tasks", label: "Task reviews", done: accepted, total: tasks.length, state: settle(tasks.length, accepted, busy(nodeId("tasks")).length) },
  ];
  if (change) {
    stages.push({ id: "change", label: "Combined review", done: reviewed, total: pieces, state: settle(pieces, reviewed, reviewing ? 1 : 0, blocking > 0),
      detail: [blocking ? `${blocking} to fix` : "", change.omitted ? `${change.omitted} not reviewed` : ""].filter(Boolean).join(", ") || undefined });
  }
  if (gates.length) {
    const state = settle(gates.length, passed, deciding ? 1 : 0, failed > 0);
    stages.push({ id: "checks", label: "Final checks", done: passed, total: gates.length, state, detail: failed ? `${failed} failed` : undefined });
    reviewers.push({ id: nodeId("checks"), title: "Final checks", pass: "checks", state, done: passed, total: gates.length,
      working: deciding ? 1 : 0, blocking: failed, minor: 0 });
  }
  stages.push({ id: "deliver", label: "Delivery", done: delivered ? 1 : 0, total: 1,
    state: delivered ? "done" : waitsForUser && !over ? "waiting" : stopped ? "bad" : "waiting",
    detail: waitsForUser && !over ? "Needs your answer" : stopped && !delivered ? (gone ? "Not running" : "Stopped") : undefined });
  findings.sort((a, b) => Number(a.severity === "minor") - Number(b.severity === "minor"));
  return { stages, reviewers, parts, findings, working, nodes, ...(gone && { not_running: true }) };
}
