// Observability derived from recorded coordinator state only.
// Every value here comes from a checkpoint field; nothing infers execution,
// delivery or reasoning that the runtime did not record. Older checkpoints
// without events, call logs, artifacts or consumption fields degrade to
// "not recorded" rather than guessed values.

import { loggedStep } from "./steps.js";

const STATES = {
  planned: { label: "Planned", tone: "idle" },
  spawned: { label: "Spawned", tone: "idle" },
  idle: { label: "Idle", tone: "idle" },
  queued: { label: "Queued", tone: "wait" },
  pending_deps: { label: "Waiting on deps", tone: "wait" },
  frozen_budget: { label: "Budget frozen", tone: "wait" },
  running: { label: "Executing", tone: "active" },
  working: { label: "Executing", tone: "active" },
  active: { label: "Executing", tone: "active" },
  awaiting_review: { label: "In review", tone: "review" },
  revision_requested: { label: "Revision requested", tone: "review" },
  review: { label: "In review", tone: "review" },
  accepted: { label: "Done", tone: "done" },
  completed: { label: "Done", tone: "done" },
  done: { label: "Done", tone: "done" },
  delivered: { label: "Delivered", tone: "done" },
  blocked: { label: "Blocked", tone: "bad" },
  stalled: { label: "Stalled", tone: "bad" },
  failed: { label: "Failed", tone: "bad" },
  rejected: { label: "Rejected", tone: "bad" },
  partial_terminated: { label: "Terminated", tone: "bad" },
  terminated: { label: "Terminated", tone: "bad" },
};

export function lifecycle(status) {
  const key = String(status ?? "").toLowerCase();
  return STATES[key] || { label: String(status ?? "Unknown").replaceAll("_", " "), tone: "idle", key };
}

const TIER_DEFS = [
  ["orchestrator", "Orchestrator"],
  ["team_lead", "Team leads"],
  ["specialist", "Specialists"],
];

const EVENT_LABELS = {
  swarm_initialized: "Swarm initialized",
  swarm_recovered: "Swarm recovered",
  plan_approved: "Plan approved",
  team_spawned: "Team spawned",
  task_dispatched: "Task dispatched",
  task_queued: "Task queued",
  task_state_changed: "State changed",
  task_started: "Task started",
  task_completed: "Task completed",
  task_blocked: "Task blocked",
  task_failed: "Task failed",
  task_accepted: "Task accepted",
  task_interrupted: "Task interrupted",
  deps_unblocked: "Deps unblocked",
  artifact_registered: "Artifact registered",
  queue_drained: "Queue drained",
  message_sent: "Message sent",
  message_consumed: "Message consumed",
  tool_called: "Tool called",
  gate_checked: "Gate checked",
  gate_check_started: "Gate checks started",
  gate_check_stopped: "Gate checks stopped",
  change_review_started: "Combined review started",
  change_review_finished: "Combined review finished",
  model_call_started: "Model call started",
  model_stream_progress: "Model stream progress",
  autonomy_recovery_started: "Recovery started",
  autonomy_recovery_result: "Recovery result",
  autonomy_recovery_stalled: "Recovery stalled",
  autonomy_recovery_refused: "Recovery refused",
  issue_resolved: "Issue resolved",
  model_call_succeeded: "Model call succeeded",
  model_call_failed: "Model call failed",
  fallback_taken: "Fallback taken",
  rate_limit_hit: "Rate limit hit",
  output_repaired: "Output repaired",
  review_failed: "Review failed",
  gate_passed: "Gate passed",
  gate_failed: "Gate failed",
  merge_blocked: "Merge blocked",
  swarm_delivered: "Swarm delivered",
  swarm_terminated: "Swarm terminated",
  contract_change_proposed: "Contract change proposed",
  contract_changed: "Contract changed",
  task_retry_queued: "Task retry queued",
  autonomy_started: "Autonomy started",
  autonomy_plan_decision: "Plan decision",
  autonomy_lead_decomposed: "Lead decomposed",
  autonomy_lead_skipped: "Task given directly",
  autonomy_lead_round: "Lead follow-up",
  autonomy_lead_review: "Lead review",
  autonomy_task_dispatched: "Task dispatched",
  autonomy_integration_decision: "Integration decision",
  autonomy_delivery_refused: "Delivery refused",
  autonomy_awaiting_human: "Awaiting human",
  autonomy_completed: "Autonomy completed",
  autonomy_interrupted_pause: "Interrupted pause",
  autonomy_interrupted_retry: "Interrupted retry",
  human_gate_decided: "Human gate decided",
};

const EVENT_KINDS = {
  message_sent: "message",
  message_consumed: "message",
  task_dispatched: "task",
  task_queued: "task",
  task_state_changed: "task",
  task_started: "task",
  task_completed: "task",
  task_blocked: "task",
  task_failed: "task",
  task_accepted: "task",
  task_interrupted: "task",
  deps_unblocked: "task",
  artifact_registered: "task",
  queue_drained: "task",
  tool_called: "task",
  gate_checked: "task",
  gate_check_started: "gate",
  gate_check_stopped: "gate",
  change_review_started: "review",
  change_review_finished: "review",
  model_call_started: "call",
  model_stream_progress: "call",
  autonomy_recovery_started: "task",
  autonomy_recovery_result: "task",
  autonomy_recovery_stalled: "task",
  autonomy_recovery_refused: "task",
  issue_resolved: "task",
  model_call_succeeded: "call",
  model_call_failed: "call",
  fallback_taken: "call",
  rate_limit_hit: "call",
  output_repaired: "call",
  review_failed: "review",
  gate_passed: "gate",
  gate_failed: "gate",
  merge_blocked: "gate",
  swarm_delivered: "gate",
  swarm_terminated: "gate",
  task_retry_queued: "task",
  autonomy_started: "system",
  autonomy_plan_decision: "system",
  autonomy_lead_decomposed: "task",
  autonomy_lead_skipped: "task",
  autonomy_lead_round: "system",
  autonomy_lead_review: "review",
  autonomy_task_dispatched: "task",
  autonomy_integration_decision: "gate",
  autonomy_delivery_refused: "gate",
  autonomy_awaiting_human: "gate",
  autonomy_completed: "system",
  autonomy_interrupted_pause: "system",
  autonomy_interrupted_retry: "task",
  human_gate_decided: "gate",
};

const sum = (list, f) => list.reduce((n, x) => n + (Number(f(x)) || 0), 0);
const round4 = (n) => Number(n.toFixed(4));

function bucket(logs) {
  return {
    calls: logs.length,
    input_tokens: sum(logs, (c) => c.usage?.input_tokens),
    output_tokens: sum(logs, (c) => c.usage?.output_tokens),
    total_tokens: sum(logs, (c) => (c.usage?.input_tokens || 0) + (c.usage?.output_tokens || 0)),
    cost_units: round4(sum(logs, (c) => c.cost_units)),
    errors: logs.filter((c) => c.error).length,
    fallbacks: logs.filter((c) => c.fallback_from).length,
  };
}

function groupBy(list, key) {
  const out = {};
  for (const item of list) {
    const k = key(item);
    if (k == null) continue;
    (out[k] ||= []).push(item);
  }
  return out;
}

export function derive(run, { simulated = false } = {}) {
  const tasks = Object.values(run.tasks || {});
  const teams = Object.values(run.teams || {});
  const calls = run.call_logs || [];
  const messages = run.blackboard?.messages || [];
  const events = run.events || [];
  const decisions = run.blackboard?.decisions || [];
  const issues = run.blackboard?.issues || [];
  const final = run.final || null;
  const tasksById = run.tasks || {};
  const artifacts = Object.values(run.artifacts || {});

  const census = { tasks: {}, teams: {}, agents: {} };
  for (const t of tasks) {
    const s = lifecycle(t.status);
    census.tasks[s.label] = (census.tasks[s.label] || 0) + 1;
  }
  for (const t of teams) {
    const s = lifecycle(t.status);
    census.teams[s.label] = (census.teams[s.label] || 0) + 1;
  }
  const agents = [
    run.orchestrator,
    ...teams.flatMap((t) => [t.lead, ...(t.specialists || [])]),
  ].filter(Boolean);
  for (const a of agents) {
    const s = lifecycle(a.status);
    census.agents[s.label] = (census.agents[s.label] || 0) + 1;
  }

  const tiers = TIER_DEFS.map(([key, label]) => {
    const logs = calls.filter((c) => c.tier === key);
    return {
      key,
      label,
      ...bucket(logs),
      agents: new Set(logs.map((c) => c.agent_id)).size,
      boundAlias: run.config?.model_bindings?.tiers?.[key] || null,
    };
  });

  const byAgent = {};
  for (const [id, logs] of Object.entries(groupBy(calls, (c) => c.agent_id)))
    byAgent[id] = bucket(logs);
  const byTask = {};
  for (const [id, logs] of Object.entries(groupBy(calls, (c) => c.task_id)))
    byTask[id] = bucket(logs);

  // Recorded snapshots (budget_snapshot is persisted per checkpoint in schema
  // v2; final.usage is recorded at merge). Call-log sums are always derived so
  // older checkpoints still show usage, clearly labelled as derived.
  const recordedUsage = run.budget_snapshot || final?.usage || null;
  const usage = {
    ...bucket(calls),
    recorded: calls.length > 0,
    estimated: calls.some((c) => c.usage?.estimated),
    by_alias: Object.fromEntries(
      Object.entries(groupBy(calls, (c) => c.alias)).map(([k, v]) => [k, bucket(v)]),
    ),
    by_team: Object.fromEntries(
      Object.entries(groupBy(calls, (c) => c.team_id)).map(([k, v]) => [k, bucket(v)]),
    ),
    token_budget_total:
      run.config?.budgets?.token_budget_total ?? run.limits?.token_budget_total ?? null,
    cost_ceiling: run.config?.budgets?.cost_ceiling ?? null,
    snapshot: recordedUsage,
    snapshotSource: run.budget_snapshot ? "checkpoint" : final?.usage ? "merge" : null,
  };

  const byChannel = {};
  let consumed = 0;
  for (const m of messages) {
    const ch = m.channel || "unspecified";
    byChannel[ch] = (byChannel[ch] || 0) + 1;
    if (m.consumed_by) consumed += 1;
  }

  const reviews = tasks.flatMap((t) => t.reviews || []);
  const verdicts = { accept: 0, revise: 0, reject: 0 };
  for (const r of reviews) if (r.verdict in verdicts) verdicts[r.verdict] += 1;
  const reviewSummary = {
    rounds: reviews.length,
    verdicts,
    escalations: events.filter((e) => e.type === "review_failed" && e.payload?.escalated).length,
    withoutArtifact: tasks
      .filter((t) => (t.reviews || []).length > 0 && !t.envelope && !t.raw_text)
      .map((t) => t.task_id || t.agent_id),
  };

  const gates = {
    planned: run.blackboard?.plan?.gates || [],
    results: final?.gate_results || [],
    finalStatus: final?.status || null,
    finalSummary: final?.summary || null,
    mergeBlocked: events.filter((e) => e.type === "merge_blocked").map((e) => e.payload?.problems || []),
    gateFailures: events.filter((e) => e.type === "gate_failed").map((e) => e.payload),
    // Autonomous integration rounds the runtime refused before delivery.
    refusals: events.filter((e) => e.type === "autonomy_delivery_refused").map((e) => e.payload),
  };

  const flags = [];
  const flag = (id, severity, text, evidence) => flags.push({ id, severity, text, evidence });
  const failedGates = gates.results.filter((g) => !g.passed);
  if (final?.status === "delivered" && failedGates.length > 0)
    flag("gate-failed-delivered", "error",
      `Run was delivered even though ${failedGates.length} gate(s) failed.`,
      failedGates.map((g) => g.gate_id));
  const mergedArtifacts = (final?.team_deliverables || []).flatMap((td) =>
    (td.artifacts || []).map((a) => ({ team: td.team_id, task: tasksById[a.task_id], artifact: a })),
  );
  const unreviewed = mergedArtifacts.filter((m) => m.task?.status === "awaiting_review");
  if (unreviewed.length > 0)
    flag("unreviewed-merged", "error",
      `${unreviewed.length} merged artifact(s) were never reviewed (awaiting_review at merge).`,
      unreviewed.map((m) => m.artifact.task_id));
  const hollow = tasks.filter((t) => t.status === "accepted" && !t.envelope && !t.raw_text);
  if (hollow.length > 0)
    flag("accepted-without-deliverable", "error",
      `${hollow.length} task(s) were accepted with no recorded deliverable or execution.`,
      hollow.map((t) => t.task_id || t.agent_id));
  if (final?.status === "delivered" && calls.length === 0)
    flag("delivered-no-calls", "error",
      "Run was delivered with zero recorded model calls.", []);
  const readyNotRun = tasks.filter(
    (t) =>
      t.status === "queued" &&
      !byTask[t.task_id] &&
      (t.spec?.depends_on || []).every((id) => tasksById[id]?.status === "accepted"),
  );
  if (readyNotRun.length > 0)
    flag("ready-not-scheduled", "info",
      `${readyNotRun.length} task(s) are queued with met dependencies but have no recorded execution.`,
      readyNotRun.map((t) => t.task_id || t.agent_id));
  if (reviewSummary.withoutArtifact.length > 0)
    flag("review-without-artifact", "error",
      `${reviewSummary.withoutArtifact.length} review(s) were recorded against tasks with no deliverable.`,
      reviewSummary.withoutArtifact);
  // Simulated demos are illustrative; integrity checks apply to real runs only.
  if (simulated) flags.length = 0;

  return {
    simulated,
    hasRuntimeEvidence: events.length > 0 || calls.length > 0,
    schemaVersion: run.schema_version ?? null,
    recoveredAt: run.recovered_at ?? null,
    phase: run.phase || null,
    classification: run.classification || null,
    request: run.request || null,
    census,
    tiers,
    usage,
    byAgent,
    byTask,
    artifacts: {
      count: artifacts.length,
      versions: artifacts.map((a) => ({ task_id: a.task_id, artifact_id: a.artifact_id, version: a.version })),
    },
    messages: {
      updates: run.updates || [],
      total: messages.length,
      consumed,
      byChannel,
      contractMessages: messages.filter((m) => m.channel === "contract").length,
      // Consumption (consumed_by/consumed_at) is the only delivery evidence the
      // runtime records; unconsumed messages have no delivery proof.
      consumptionTracked: messages.some((m) => "consumed_by" in m) || (run.schema_version ?? 0) >= 2,
    },
    reviews: reviewSummary,
    gates,
    flags,
    counts: {
      tasks: tasks.length,
      teams: teams.length,
      agents: agents.length,
      calls: calls.length,
      events: events.length,
      decisions: decisions.length,
      issues: issues.length,
      openIssues: issues.filter((i) => i.status === "open").length,
    },
  };
}

// Builds the activity timeline. Entry shape stays compatible with the original
// viewer feed ({from, to, text, time, type}) and adds kind + evidence.
export function timeline(run, { rootId, leadOf, resolve }) {
  const events = [];
  const tasks = Object.values(run.tasks || {});
  const tasksById = run.tasks || {};
  const leads = leadOf;
  const push = (e) => events.push(e);
  const taskRoute = (taskId) => {
    const t = tasksById[taskId];
    return { from: leads(t?.team_id) || null, to: t?.agent_id || null, task: t };
  };

  for (const e of run.events || []) {
    if (e.type !== "team_spawned") continue;
    const id = e.payload?.team_id;
    push({
      from: rootId,
      to: leads(id) || null,
      text: run.teams?.[id]?.mandate || "Team spawned",
      time: e.timestamp,
      type: "Team spawned",
      kind: "system",
      evidence: { team_id: id, specialist_count: e.payload?.specialist_count },
    });
  }

  const msgs = run.blackboard?.messages || [];
  const consumptionFields =
    (run.schema_version ?? 0) >= 2 || msgs.some((m) => "consumed_by" in m);
  for (const m of msgs) {
    push({
      from: resolve(m.from),
      to: m.to === "lead" ? leads(m.from_team) || null : resolve(m.to),
      text: [m.subject, m.body].filter(Boolean).join(" · "),
      time: m.timestamp,
      type: "Message",
      kind: "message",
      evidence: {
        message_id: m.message_id,
        channel: m.channel || null,
        from_tier: m.from_tier || null,
        to_tier: m.to_tier || null,
        contract_id: m.contract_id || null,
        consumed_by: m.consumed_by || null,
        consumed_at: m.consumed_at || null,
        delivery: m.consumed_by
          ? "consumed"
          : consumptionFields
            ? "unconsumed"
            : "untracked",
      },
    });
  }

  const dispatchEvents = (run.events || []).filter(
    (e) =>
      (e.type === "task_dispatched" || e.type === "autonomy_task_dispatched") &&
      e.payload?.task_id,
  );
  const dispatched = new Set(dispatchEvents.map((e) => e.payload.task_id));
  // The coordinator's task_dispatched row is canonical; the autonomy runtime
  // emits a second event for the same dispatch, which must not double it.
  const canonicalDispatch = new Set(
    dispatchEvents
      .filter((e) => e.type === "task_dispatched")
      .map((e) => e.payload.task_id),
  );
  // Recorded task reviews are canonical; autonomy_lead_review decisions for
  // the same task/round are deduped against them (kept only when no review
  // record exists, e.g. the review call failed before recording).
  const recordedReviews = new Set(
    tasks.flatMap((t) => (t.reviews || []).map((r) => `${t.task_id}:${r.round}`)),
  );
  for (const t of tasks) {
    const lead = leads(t.team_id) || null;
    if (!dispatched.has(t.task_id))
      push({
        from: lead,
        to: t.agent_id,
        text: t.spec?.objective,
        time: t.created_at,
        type: "Task",
        kind: "task",
        evidence: { task_id: t.task_id, status: t.status, depends_on: t.spec?.depends_on || [] },
      });
    if (t.envelope)
      push({
        from: t.agent_id,
        to: lead,
        text:
          t.envelope.status +
          " · " +
          (t.envelope.self_check?.notes || t.spec?.objective),
        time: t.envelope.produced_at || t.completed_at || t.updated_at,
        type: "Result",
        kind: "task",
        evidence: {
          task_id: t.task_id,
          status: t.envelope.status,
          self_check_passed: t.envelope.self_check?.passed,
          has_deliverable: Boolean(t.envelope.deliverable),
        },
      });
    for (const r of t.reviews || [])
      push({
        from: lead,
        to: t.agent_id,
        text: r.verdict + " · " + (r.feedback || []).join(" "),
        time: r.timestamp,
        type: "Review",
        kind: "review",
        evidence: { task_id: t.task_id, round: r.round, reviewer: r.reviewer, verdict: r.verdict },
      });
  }

  const logged = new Set(
    (run.call_logs || []).map((c) => `${c.trace_id}:${c.attempt}`),
  );
  for (const c of run.call_logs || [])
    push({
      from: c.agent_id,
      to: c.provider,
      text:
        c.model_used +
        " · " +
        c.latency_ms +
        " ms · " +
        (c.error ? "Error" : c.stop_reason || "Completed"),
      type: "Model call",
      time: c.timestamp,
      kind: "call",
      evidence: {
        trace_id: c.trace_id,
        task_id: c.task_id,
        tier: c.tier,
        alias: c.alias,
        attempt: c.attempt,
        fallback_from: c.fallback_from,
        usage: c.usage,
        cost_units: c.cost_units,
        latency_ms: c.latency_ms,
        stop_reason: c.stop_reason,
        error: c.error,
      },
    });

  // The tool log names the file or command, which the event for the same call doesn't.
  const toolLog = run.tool_log || [];
  for (const t of toolLog)
    if (!t.detail?.given)
      push({
        from: t.agent_id,
        to: null,
        text: loggedStep(t),
        time: t.timestamp,
        type: t.ok ? "Tool call" : "Tool call failed",
        kind: "tool",
        evidence: { task_id: t.task_id, tool: t.tool, ok: t.ok, duration_ms: t.duration_ms, exit_code: t.detail?.exit_code },
      });
  const sentMessages = new Set(
    (run.events || [])
      .filter((e) => e.type === "message_sent" && e.payload?.message_id)
      .map((e) => e.payload.message_id),
  );
  for (const e of run.events || []) {
    const p = e.payload || {};
    if (e.type === "team_spawned") continue;
    if (e.type === "tool_called" && toolLog.length) continue;
    if (e.type === "message_sent" && sentMessages.has(p.message_id)) continue;
    if (e.type === "autonomy_task_dispatched" && canonicalDispatch.has(p.task_id)) continue;
    if (e.type === "autonomy_lead_review" && recordedReviews.has(`${p.task_id}:${p.round}`)) continue;
    if (
      (e.type === "model_call_succeeded" || e.type === "model_call_failed") &&
      logged.has(`${p.trace_id}:${p.attempt ?? 1}`)
    )
      continue;
    const label = EVENT_LABELS[e.type] || String(e.type).replaceAll("_", " ");
    const kind = EVENT_KINDS[e.type] || "system";
    let from = null,
      to = null,
      text = label,
      evidence = { type: e.type, ...p };
    if (e.type === "task_dispatched" || e.type === "autonomy_task_dispatched") {
      const t = tasksById[p.task_id];
      from = leads(p.team_id) || null;
      to = p.agent_id || null;
      text = t?.spec?.objective || p.task_id || label;
      evidence = { task_id: p.task_id, status: p.status, role_id: p.role_id, depends_on: p.depends_on };
    } else if (e.type === "task_state_changed") {
      const r = taskRoute(p.task_id);
      from = r.from;
      to = r.to;
      text = `${r.task?.spec?.objective || p.task_id} · ${p.from} → ${p.to}`;
      evidence = { task_id: p.task_id, from: p.from, to: p.to };
    } else if (e.type === "task_started") {
      const r = taskRoute(p.task_id);
      from = r.from;
      to = p.agent_id || r.to;
      text = `${r.task?.spec?.objective || p.task_id} · attempt ${p.attempt ?? 1}`;
      evidence = {
        task_id: p.task_id,
        attempt: p.attempt,
        upstream_artifacts: p.upstream_artifacts,
        messages_consumed: p.messages_consumed,
      };
    } else if (e.type === "task_queued") {
      const r = taskRoute(p.task_id);
      from = r.from;
      to = r.to;
      text = `${r.task?.spec?.objective || p.task_id} · ${p.reason || "queued"}`;
      evidence = { task_id: p.task_id, reason: p.reason };
    } else if (e.type === "task_completed" || e.type === "task_accepted") {
      const r = taskRoute(p.task_id);
      from = p.agent_id || r.to;
      to = r.from;
      text =
        e.type === "task_accepted"
          ? `${r.task?.spec?.objective || p.task_id} · round ${p.round ?? "?"} · artifact v${p.artifact_version ?? "?"}`
          : `${r.task?.spec?.objective || p.task_id} · ${p.status || "awaiting_review"}`;
      evidence = { task_id: p.task_id, round: p.round, artifact_version: p.artifact_version, status: p.status };
    } else if (e.type === "task_blocked" || e.type === "task_failed" || e.type === "task_interrupted") {
      const r = taskRoute(p.task_id);
      from = r.to;
      to = r.from;
      text = `${r.task?.spec?.objective || p.task_id}${p.reason ? " · " + p.reason : ""}${p.code ? " · " + p.code : ""}`;
      evidence = { task_id: p.task_id, needs: p.needs, reason: p.reason, code: p.code, upstream: p.upstream };
    } else if (e.type === "deps_unblocked") {
      const r = taskRoute(p.task_id);
      from = r.from;
      to = r.to;
      text = `${r.task?.spec?.objective || p.task_id} · dependencies accepted`;
      evidence = { task_id: p.task_id, depends_on: p.depends_on };
    } else if (e.type === "artifact_registered") {
      const r = taskRoute(p.task_id);
      from = r.to;
      to = r.from;
      text = `${r.task?.spec?.objective || p.task_id} · v${p.version ?? "?"}`;
      evidence = { task_id: p.task_id, artifact_id: p.artifact_id, version: p.version };
    } else if (e.type === "queue_drained") {
      text = `${p.remaining_queued ?? 0} queued · ${p.pending_deps ?? 0} waiting on deps`;
    } else if (e.type === "message_consumed") {
      const m = (run.blackboard?.messages || []).find((x) => x.message_id === p.message_id);
      from = p.agent_id || null;
      to = m ? resolve(m.from) : null;
      text = m ? [m.subject, m.body].filter(Boolean).join(" · ") : p.message_id || label;
      evidence = { message_id: p.message_id, agent_id: p.agent_id, consumed: true };
    } else if (e.type === "model_stream_progress") {
      from = p.agent_id || null;
      text = [p.chunks != null && `${p.chunks} chunk${p.chunks === 1 ? "" : "s"}`,
        p.bytes != null && `${p.bytes} bytes`].filter(Boolean).join(" · ") || label;
      evidence = { trace_id: p.trace_id, task_id: p.task_id, attempt: p.attempt, chunks: p.chunks, bytes: p.bytes };
    } else if (e.type === "model_call_started") {
      const inFlight = !logged.has(`${p.trace_id}:${p.attempt ?? 1}`);
      if (!inFlight) continue;
      from = p.agent_id || null;
      to = p.provider || null;
      text = `${p.alias || "model"} · attempt ${p.attempt ?? 1} · no completion recorded`;
      evidence = { trace_id: p.trace_id, task_id: p.task_id, alias: p.alias, attempt: p.attempt, in_flight: true };
    } else if (e.type === "review_failed") {
      const r = taskRoute(p.task_id);
      from = r.from;
      to = r.to;
      text = `${r.task?.spec?.objective || p.task_id} · round ${p.rounds ?? "?"}${p.escalated ? " · escalated" : ""}`;
      evidence = { task_id: p.task_id, rounds: p.rounds, escalated: Boolean(p.escalated) };
    } else if (e.type === "fallback_taken") {
      from = p.agent_id || null;
      to = p.to || null;
      text = `${p.from} → ${p.to} · ${p.reason}`;
    } else if (e.type === "output_repaired") {
      from = p.agent_id || null;
      text = p.first_error || "Output repaired after validation failure";
    } else if (e.type === "rate_limit_hit") {
      to = p.provider || null;
      text = `${p.alias || p.provider} · attempt ${p.attempt ?? 1}`;
    } else if (e.type === "change_review_started") {
      text = p.auto ? "One reviewer for a small change, separate ones for a large change" : `Checks: ${["team consistency", ...(p.passes || [])].join(", ")}`;
    } else if (e.type === "change_review_finished") {
      text = `${p.parts ?? "?"} parts · ${p.blocking ?? 0} to fix · ${p.minor ?? 0} minor${p.omitted ? ` · ${p.omitted} not reviewed` : ""}`;
    } else if (e.type === "gate_check_started") {
      text = (p.gates || []).join(", ") || label;
    } else if (e.type === "plan_approved") {
      from = rootId;
      text = `${p.teams ?? "?"} teams · ${p.specialists ?? "?"} specialists`;
    } else if (e.type === "gate_passed" || e.type === "gate_failed") {
      from = rootId;
      text = `${p.gate_id || label}${e.type === "gate_failed" && p.notes ? " · " + p.notes : ""}`;
      evidence = { gate_id: p.gate_id, passed: e.type === "gate_passed", notes: p.notes };
    } else if (e.type === "merge_blocked") {
      from = rootId;
      text = (p.problems || []).join(" · ") || label;
      evidence = { problems: p.problems };
    } else if (e.type === "swarm_delivered") {
      from = rootId;
      text = `${p.teams ?? "?"} team deliverable(s) · ${p.issues ?? 0} open issue(s)`;
    } else if (e.type === "swarm_terminated") {
      from = rootId;
      text = p.reason || label;
    } else if (e.type === "swarm_initialized") {
      text = p.classification?.profile_id
        ? `${p.classification.profile_id} · ${p.classification.complexity}`
        : label;
    } else if (e.type === "swarm_recovered") {
      text = `${p.tasks ?? "?"} task(s) · ${p.accepted ?? "?"} accepted · ${p.restored_tokens ?? "?"} tokens restored`;
    } else if (e.type === "contract_change_proposed" || e.type === "contract_changed") {
      text = p.contract_id || label;
    } else if (e.type === "autonomy_started") {
      text = `${p.mode || "new"} run · cap ${p.max_model_calls ?? "?"} calls`;
    } else if (e.type === "autonomy_plan_decision") {
      from = rootId;
      text = p.action || label;
      evidence = { action: p.action, rationale: p.rationale };
    } else if (e.type === "autonomy_lead_decomposed") {
      from = leads(p.team_id) || null;
      text = `${p.action || label} · ${p.tasks ?? 0} task(s)`;
      evidence = { team_id: p.team_id, action: p.action, tasks: p.tasks };
    } else if (e.type === "autonomy_lead_skipped") {
      from = leads(p.team_id) || null;
      text = "One specialist does all of it, so there was nothing to split";
    } else if (e.type === "autonomy_lead_round") {
      from = leads(p.team_id) || null;
      text = `round ${p.round ?? "?"} · ${p.action || label}`;
      evidence = { team_id: p.team_id, round: p.round, action: p.action };
    } else if (e.type === "autonomy_lead_review") {
      const r = taskRoute(p.task_id);
      from = r.from;
      to = r.to;
      text = `${r.task?.spec?.objective || p.task_id} · ${p.verdict || label}`;
      evidence = { task_id: p.task_id, verdict: p.verdict, round: p.round, team_id: p.team_id };
    } else if (e.type === "autonomy_integration_decision") {
      from = rootId;
      text = `round ${p.round ?? "?"} · ${p.action || label}`;
      evidence = { round: p.round, action: p.action, rationale: p.rationale };
    } else if (e.type === "autonomy_delivery_refused") {
      from = rootId;
      text =
        [...(p.failed_gates || []).map((g) => `gate ${g} failed`), ...(p.problems || [])].join(" · ") || label;
      evidence = { round: p.round, problems: p.problems, failed_gates: p.failed_gates };
    } else if (e.type === "autonomy_awaiting_human") {
      from = rootId;
      text = p.reason || (p.pending_gates || []).join(", ") || label;
      evidence = { reason: p.reason, pending_gates: p.pending_gates };
    } else if (e.type === "autonomy_completed") {
      text = `${p.status || label} · ${p.calls ?? 0} recorded call(s)`;
      evidence = { status: p.status, calls: p.calls };
    } else if (e.type === "autonomy_recovery_refused") {
      from = leads(p.team_id) || null;
      text = [p.team_id, p.round != null && `round ${p.round}`].filter(Boolean).join(" · ") || label;
      evidence = { team_id: p.team_id, round: p.round };
    } else if (e.type === "autonomy_recovery_started" || e.type === "autonomy_recovery_result" ||
               e.type === "autonomy_recovery_stalled" || e.type === "issue_resolved") {
      const r = taskRoute(p.task_id);
      from = r.from || leads(p.team_id) || null;
      if (e.type === "autonomy_recovery_started") to = r.to;
      if (e.type === "autonomy_recovery_stalled") to = rootId;
      text = r.task?.spec?.objective || p.task_id || label;
      evidence = {
        team_id: p.team_id, task_id: p.task_id, attempt: p.attempt,
        status: p.status, reason: p.reason, issue_id: p.issue_id,
      };
    } else if (e.type === "autonomy_interrupted_pause") {
      text = `${(p.tasks || []).length} interrupted task(s) · explicit retry required`;
    } else if (e.type === "autonomy_interrupted_retry") {
      const r = taskRoute(p.task_id);
      from = r.from;
      to = r.to;
      text = `${r.task?.spec?.objective || p.task_id} · attempt ${p.attempt ?? "?"}`;
      evidence = { task_id: p.task_id, team_id: p.team_id, attempt: p.attempt };
    } else if (e.type === "human_gate_decided") {
      from = rootId;
      text = p.gate_id || label;
      evidence = { gate_id: p.gate_id, passed: p.passed };
    } else if (e.type === "task_retry_queued") {
      const r = taskRoute(p.task_id);
      from = r.from;
      to = r.to;
      text = `${r.task?.spec?.objective || p.task_id} · attempt ${p.next_attempt ?? "?"}/${p.max_attempts ?? "?"}`;
      evidence = { task_id: p.task_id, next_attempt: p.next_attempt, max_attempts: p.max_attempts };
    }
    push({ from, to, text, time: e.timestamp, type: label, kind, evidence });
  }

  for (const d of run.blackboard?.decisions || [])
    push({
      from: resolve(d.author),
      to: null,
      text: d.summary,
      time: d.timestamp,
      type: "Decision",
      kind: "system",
      evidence: { author: d.author, category: d.category, rationale: d.rationale },
    });

  for (const i of run.blackboard?.issues || [])
    push({
      from: null,
      to: null,
      text: i.summary,
      time: i.timestamp,
      type: "Issue",
      kind: "system",
      evidence: { severity: i.severity, source: i.source, details: i.details, status: i.status },
    });

  if (run.final)
    for (const g of run.final.gate_results || [])
      push({
        from: rootId,
        to: null,
        text: `${g.gate_id} · ${g.passed ? "passed" : "failed"}`,
        time: run.final.created_at,
        type: "Gate",
        kind: "gate",
        evidence: { gate_id: g.gate_id, passed: Boolean(g.passed), notes: g.notes },
      });

  events.sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
  return events;
}
