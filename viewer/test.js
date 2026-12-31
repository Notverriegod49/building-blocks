import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { graph } from "./graph.js";
import { demo } from "./demo.js";
import { derive, lifecycle, timeline } from "./observability.js";
import { runView, evidenceLine } from "./render.js";
import { overview, stepLine } from "./overview.js";
import { lanes } from "./lanes.js";
import { liveStep } from "./steps.js";
const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => JSON.parse(readFileSync(resolve(here, "fixtures", name), "utf8"));
const esc = (s) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const renderHelpers = { esc, icon: () => "", icons: {} };
test("connects every agent to its parent and shows all routed providers", () => {
  const g = graph(demo);
  assert.equal(g.nodes.length, 10);
  assert.equal(g.edges.length, 9);
  assert.equal(new Set(g.nodes.map((n) => n.provider)).size, 3);
  assert.deepEqual(
    g.edges.filter((e) => e.from === "art").map((e) => e.to),
    ["concept", "costume"],
  );
});
test("resolves team addresses, task overrides, reviews and calls", () => {
  const run = structuredClone(demo);
  run.blackboard.messages = [
    { from: "orchestrator", to: "team:art", body: "Brief" },
  ];
  run.tasks = {
    a: {
      agent_id: "concept",
      team_id: "art",
      spec: { objective: "Sketch" },
      status: "accepted",
      produced_by: { provider: "local", model_used: "small" },
      reviews: [{ verdict: "accept", feedback: ["ok"] }],
    },
  };
  run.call_logs = [
    {
      agent_id: "concept",
      provider: "local",
      model_used: "small",
      latency_ms: 5,
    },
  ];
  const g = graph(run);
  assert.equal(g.nodes.find((n) => n.id === "concept").model, "small");
  assert.deepEqual(
    g.events.map((e) => [e.type, e.from, e.to]),
    [
      ["Message", "o", "art"],
      ["Task", "art", "concept"],
      ["Review", "art", "concept"],
      ["Model call", "concept", "local"],
    ],
  );
});
test("accepts early checkpoints and rejects unrelated JSON", () => {
  assert.equal(
    graph({ swarm_id: "s", teams: {}, blackboard: {} }).nodes.length,
    1,
  );
  assert.throws(() => graph({}));
});
import { xl, advance } from "./xl.js";
test("XL roster has visible objectives and changing review states", () => {
  const before = graph(xl);
  assert.equal(before.nodes.length, 51);
  assert.equal(before.nodes.filter((n) => n.tier === 1).length, 10);
  assert.equal(before.nodes.filter((n) => n.tier === 2).length, 40);
  assert.ok(
    before.nodes.every((n) => n.work && n.work !== "No recorded assignment"),
  );
  advance();
  const after = graph(xl);
  assert.equal(
    after.nodes.filter((n, i) => n.status !== before.nodes[i].status).length,
    1,
  );
  assert.equal(after.events[0].type, "Message");
});
test("running work takes precedence over a newer queued assignment", () => {
  const run = structuredClone(demo);
  run.tasks.future = {
    ...run.tasks.body,
    spec: { objective: "Next" },
    status: "queued",
    created_at: new Date().toISOString(),
  };
  assert.equal(
    graph(run).nodes.find((n) => n.id === "body").work,
    run.tasks.body.spec.objective,
  );
});

test("lifecycle distinguishes planned, spawned, queued, executing, blocked, review and done", () => {
  assert.equal(lifecycle("planned").label, "Planned");
  assert.equal(lifecycle("spawned").tone, "idle");
  assert.equal(lifecycle("queued").tone, "wait");
  assert.equal(lifecycle("pending_deps").label, "Waiting on deps");
  assert.equal(lifecycle("running").label, "Executing");
  assert.equal(lifecycle("working").tone, "active");
  assert.equal(lifecycle("blocked").tone, "bad");
  assert.equal(lifecycle("awaiting_review").tone, "review");
  assert.equal(lifecycle("revision_requested").tone, "review");
  assert.equal(lifecycle("accepted").label, "Done");
  assert.equal(lifecycle("frozen_budget").tone, "wait");
  assert.equal(lifecycle("rejected").tone, "bad");
  assert.equal(lifecycle("something_new").label, "something new");
});

test("real checkpoint: only specialist tier has recorded calls, usage matches call logs", () => {
  const run = fixture("checkpoint-run.json");
  const obs = derive(run);
  const specialist = obs.tiers.find((t) => t.key === "specialist");
  assert.equal(specialist.calls, run.call_logs.length);
  assert.ok(specialist.calls > 0);
  for (const key of ["orchestrator", "team_lead"]) {
    const tier = obs.tiers.find((t) => t.key === key);
    assert.equal(tier.calls, 0, `${key} must show no recorded calls`);
    assert.equal(tier.boundAlias, "specialist_default");
  }
  const tokens = run.call_logs.reduce(
    (n, c) => n + c.usage.input_tokens + c.usage.output_tokens,
    0,
  );
  assert.equal(obs.usage.total_tokens, tokens);
  assert.equal(obs.usage.snapshotSource, "checkpoint");
  assert.equal(obs.usage.snapshot.total_tokens, run.budget_snapshot.total_tokens);
  assert.equal(obs.simulated, false);
  assert.equal(obs.hasRuntimeEvidence, true);
});

test("real checkpoint: timeline covers runtime events, consumption and gate outcomes without duplicates", () => {
  const run = fixture("checkpoint-run.json");
  const g = graph(run);
  const types = new Set(g.events.map((e) => e.type));
  for (const t of [
    "Task dispatched",
    "Task started",
    "State changed",
    "Message",
    "Message consumed",
    "Review",
    "Review failed",
    "Model call",
    "Artifact registered",
    "Deps unblocked",
    "Gate failed",
    "Merge blocked",
    "Gate",
    "Swarm delivered",
  ])
    assert.ok(types.has(t), `timeline missing ${t}`);
  // task_dispatched events replace synthetic Task entries (no double rows)
  const dispatchedIds = new Set(
    run.events.filter((e) => e.type === "task_dispatched").map((e) => e.payload.task_id),
  );
  assert.ok(dispatchedIds.size > 0);
  assert.equal(g.events.filter((e) => e.type === "Task").length, 0);
  // completed calls appear once (from call_logs), not again as started/succeeded events
  const callRows = g.events.filter((e) => e.type === "Model call");
  assert.equal(callRows.length, run.call_logs.length);
  assert.equal(g.events.filter((e) => e.evidence?.in_flight).length, 0);
  // delivery evidence: the lead->specialist message was consumed, the reply was not
  const messages = g.events.filter((e) => e.type === "Message");
  const consumed = messages.filter((e) => e.evidence.consumed_by);
  assert.equal(consumed.length, 1);
  assert.equal(consumed[0].evidence.delivery, "consumed");
  assert.ok(messages.some((e) => e.evidence.delivery === "unconsumed"));
  // the started event carries mailbox consumption evidence
  const started = g.events.find(
    (e) => e.type === "Task started" && e.evidence.messages_consumed > 0,
  );
  assert.ok(started);
  // gate outcomes: a failed gate blocked one merge, final gates passed
  assert.ok(g.events.some((e) => e.type === "Gate failed" && e.evidence.passed === false));
  assert.ok(g.events.some((e) => e.type === "Merge blocked" && e.evidence.problems.length > 0));
  const finalGates = g.events.filter((e) => e.type === "Gate");
  assert.ok(finalGates.length > 0 && finalGates.every((e) => e.evidence.passed));
});

test("real checkpoint: reviews, escalations, artifacts and clean integrity", () => {
  const run = fixture("checkpoint-run.json");
  const obs = derive(run);
  assert.ok(obs.reviews.verdicts.revise >= 3);
  assert.ok(obs.reviews.verdicts.accept > 0);
  assert.equal(obs.reviews.escalations, 1);
  assert.equal(obs.artifacts.count, Object.keys(run.artifacts).length);
  assert.equal(obs.messages.consumed, 1);
  assert.deepEqual(obs.flags.filter((f) => f.severity === "error"), []);
  const rejected = Object.values(run.tasks).find((t) => t.status === "rejected");
  assert.equal(rejected.execution_attempts, 3);
  assert.ok(Object.values(run.tasks).some((t) => t.status === "blocked"));
});

test("executing checkpoint: running task and in-flight call are shown from recorded evidence", () => {
  const run = fixture("checkpoint-executing.json");
  const g = graph(run);
  const obs = derive(run);
  assert.equal(obs.census.tasks.Executing, 1);
  assert.ok(g.nodes.some((n) => n.state.label === "Executing"));
  const inflight = g.events.filter((e) => e.evidence?.in_flight);
  assert.equal(inflight.length, 1);
  assert.equal(inflight[0].kind, "call");
  assert.match(inflight[0].text, /no completion recorded/);
  const started = run.events.filter((e) => e.type === "model_call_started");
  assert.ok(started.length > run.call_logs.length);
});

test("healthy checkpoint: delivered with passing gates and no integrity flags", () => {
  const run = fixture("checkpoint-healthy.json");
  const obs = derive(run);
  assert.equal(obs.gates.finalStatus, "delivered");
  assert.ok(obs.gates.results.every((g) => g.passed));
  assert.deepEqual(obs.flags, []);
  assert.equal(obs.tiers.find((t) => t.key === "specialist").calls, run.call_logs.length);
});

test("autonomy checkpoint: all three tiers record real calls, usage matches call logs", () => {
  const run = fixture("checkpoint-autonomy.json");
  const obs = derive(run);
  const counted = (tier) => run.call_logs.filter((c) => c.tier === tier).length;
  // Compact fixture: 2 tasks, 12 recorded calls (3 orchestrator, 6 lead, 3 specialist).
  assert.equal(Object.keys(run.tasks).length, 2);
  assert.equal(run.call_logs.length, 12);
  for (const key of ["orchestrator", "team_lead", "specialist"]) {
    const tier = obs.tiers.find((t) => t.key === key);
    assert.ok(counted(key) > 0, `${key} must have recorded calls`);
    assert.equal(tier.calls, counted(key));
    assert.equal(tier.boundAlias, "mock-fast");
    assert.equal(tier.errors, 0);
  }
  assert.equal(obs.tiers.find((t) => t.key === "orchestrator").calls, 3);
  assert.equal(obs.tiers.find((t) => t.key === "team_lead").calls, 6);
  assert.equal(obs.tiers.find((t) => t.key === "specialist").calls, 3);
  assert.equal(obs.tiers.find((t) => t.key === "orchestrator").agents, 1);
  assert.equal(obs.tiers.find((t) => t.key === "team_lead").agents, 2);
  assert.equal(obs.tiers.find((t) => t.key === "specialist").agents, 2);
  const tokens = run.call_logs.reduce(
    (n, c) => n + c.usage.input_tokens + c.usage.output_tokens,
    0,
  );
  assert.equal(obs.usage.total_tokens, tokens);
  assert.equal(obs.usage.snapshotSource, "checkpoint");
  assert.equal(obs.usage.snapshot.total_tokens, run.budget_snapshot.total_tokens);
  assert.equal(obs.simulated, false);
  assert.equal(obs.hasRuntimeEvidence, true);
  // Reasoning-tier receipts are attributed to the orchestrator and each lead.
  assert.equal(obs.byAgent[run.orchestrator.agent_id].calls, counted("orchestrator"));
  for (const team of Object.values(run.teams)) {
    assert.equal(
      obs.byAgent[team.lead.agent_id].calls,
      run.call_logs.filter((c) => c.agent_id === team.lead.agent_id).length,
    );
    assert.ok(obs.byAgent[team.lead.agent_id].calls > 0);
  }
});

test("autonomy checkpoint: timeline shows tier receipts, consumption and gate evidence without duplicates", () => {
  const run = fixture("checkpoint-autonomy.json");
  const g = graph(run);
  const types = new Set(g.events.map((e) => e.type));
  for (const t of [
    "Autonomy started",
    "Plan decision",
    "Lead decomposed",
    "Lead follow-up",
    "Integration decision",
    "Delivery refused",
    "Task dispatched",
    "Task started",
    "Message",
    "Message consumed",
    "Review",
    "Review failed",
    "Model call",
    "Artifact registered",
    "Gate passed",
    "Swarm delivered",
    "Gate",
  ])
    assert.ok(types.has(t), `timeline missing ${t}`);
  // One row per recorded call, with the tier receipt on each row.
  const callRows = g.events.filter((e) => e.type === "Model call");
  assert.equal(callRows.length, run.call_logs.length);
  for (const tier of ["orchestrator", "team_lead", "specialist"]) {
    assert.equal(
      callRows.filter((e) => e.evidence.tier === tier).length,
      run.call_logs.filter((c) => c.tier === tier).length,
      `${tier} call rows must match recorded logs`,
    );
  }
  assert.equal(g.events.filter((e) => e.evidence?.in_flight).length, 0);
  // autonomy_task_dispatched must not double the coordinator's dispatch rows.
  assert.equal(
    g.events.filter((e) => e.type === "Task dispatched").length,
    Object.keys(run.tasks).length,
  );
  assert.equal(g.events.filter((e) => e.type === "Task").length, 0);
  // autonomy_lead_review must not double the recorded task reviews.
  const recordedReviews = Object.values(run.tasks).flatMap((t) => t.reviews || []);
  assert.equal(g.events.filter((e) => e.type === "Review").length, recordedReviews.length);
  assert.ok(!types.has("Lead review"), "recorded reviews must not be duplicated");
  assert.ok(g.events.some((e) => e.type === "Review" && e.evidence.verdict === "revise"));
  // Consumption receipts at all three tiers: orchestrator, lead and specialist.
  const consumed = g.events.filter((e) => e.type === "Message consumed");
  assert.equal(
    consumed.length,
    run.events.filter((e) => e.type === "message_consumed").length,
  );
  const consumers = new Set(consumed.map((e) => e.evidence.agent_id));
  assert.ok(consumers.has(run.orchestrator.agent_id));
  assert.ok(consumers.has(Object.values(run.teams)[0].lead.agent_id));
  assert.ok(consumers.has(Object.values(run.teams)[0].specialists[0].agent_id));
  const messages = g.events.filter((e) => e.type === "Message");
  assert.equal(messages.length, run.blackboard.messages.length);
  assert.ok(messages.every((e) => e.evidence.delivery === "consumed"));
  // The specialist mailbox receipt is on the task_started event.
  assert.ok(
    g.events.some((e) => e.type === "Task started" && e.evidence.messages_consumed > 0),
  );
  // Gate evidence: a refused round with the failed gate, then passing final gates.
  const refused = g.events.find((e) => e.type === "Delivery refused");
  assert.deepEqual(refused.evidence.failed_gates, ["gate_shape_lock"]);
  assert.equal(refused.evidence.round, 1);
  const integration = g.events.filter((e) => e.type === "Integration decision");
  assert.equal(integration.length, 2);
  const finalGates = g.events.filter((e) => e.type === "Gate");
  assert.ok(finalGates.length > 0 && finalGates.every((e) => e.evidence.passed));
  assert.ok(g.events.some((e) => e.type === "Swarm delivered"));
});

test("autonomy checkpoint: revision cycle, refused delivery and clean integrity", () => {
  const run = fixture("checkpoint-autonomy.json");
  const obs = derive(run);
  assert.equal(obs.reviews.verdicts.revise, 1);
  assert.equal(obs.reviews.verdicts.accept, 2);
  assert.equal(obs.reviews.escalations, 0);
  assert.equal(obs.artifacts.count, Object.keys(run.artifacts).length);
  assert.equal(obs.artifacts.count, 2);
  assert.equal(obs.messages.consumed, run.blackboard.messages.length);
  assert.equal(obs.gates.finalStatus, "delivered");
  assert.ok(obs.gates.results.every((g) => g.passed));
  assert.equal(obs.gates.refusals.length, 1);
  assert.deepEqual(obs.gates.refusals[0].failed_gates, ["gate_shape_lock"]);
  assert.deepEqual(obs.gates.mergeBlocked, []);
  assert.deepEqual(obs.flags, []);
  assert.equal(obs.counts.openIssues, 1); // the refused-delivery warning
  const revised = Object.values(run.tasks).find((t) =>
    t.spec.objective.includes("[REVISION_TARGET]"),
  );
  assert.equal(revised.execution_attempts, 2);
  assert.equal(revised.review_rounds, 2);
  assert.equal(revised.reviews[0].verdict, "revise");
  assert.equal(revised.reviews[1].verdict, "accept");
  assert.equal(revised.envelope.deliverable.fixed, "REVISION_FIXED");
  // The persisted autonomy state records the consumption cursors and rounds.
  const state = run.blackboard.kv.autonomy;
  assert.equal(state.status, "delivered");
  assert.equal(state.integration_rounds, 2);
  assert.equal(state.mailbox_cursors[run.orchestrator.agent_id], run.blackboard.messages.length);
});

test("legacy snapshot without events, calls or consumption fields degrades honestly", () => {
  const run = fixture("checkpoint-legacy.json");
  const g = graph(run);
  assert.equal(g.nodes.length, 3);
  assert.ok(g.nodes.filter((n) => n.tier === 1).every((n) => n.state.label === "Planned"));
  assert.equal(g.nodes[0].state.label, "Idle");
  const obs = derive(run);
  assert.equal(obs.usage.recorded, false);
  assert.equal(obs.usage.snapshot, null);
  assert.equal(obs.messages.consumptionTracked, false);
  assert.equal(obs.gates.finalStatus, null);
  assert.deepEqual(obs.flags, []);
  const msg = g.events.find((e) => e.type === "Message");
  assert.equal(msg.evidence.delivery, "untracked");
  assert.equal(msg.evidence.channel, null);
  assert.ok(g.events.length >= 1);
});

test("legacy delivered snapshot surfaces the documented integrity failures", () => {
  const run = fixture("checkpoint-legacy-integrity.json");
  const obs = derive(run);
  const ids = obs.flags.map((f) => f.id);
  assert.ok(ids.includes("gate-failed-delivered"));
  assert.ok(ids.includes("unreviewed-merged"));
  assert.ok(ids.includes("accepted-without-deliverable"));
  assert.ok(ids.includes("review-without-artifact"));
  assert.equal(obs.usage.snapshotSource, "merge");
  assert.equal(obs.usage.total_tokens, 3850);
  const gate = graph(run).events.find((e) => e.type === "Gate" && !e.evidence.passed);
  assert.equal(gate.evidence.gate_id, "gate_concept_lock");
});

test("hostile checkpoint text is escaped in every rendered surface", () => {
  const run = fixture("checkpoint-xss.json");
  const g = graph(run);
  const obs = derive(run);
  const board = overview(g, esc, () => "", () => "", () => "", null, null);
  const surfaces = [
    runView(obs, renderHelpers),
    ...g.events.map((e) => evidenceLine(e, esc)),
    board.summary,
    ...board.teams.map(([, html]) => html),
    ...g.nodes.map((n) => esc(n.title) + esc(n.work) + esc(n.detail)),
  ];
  for (const html of surfaces) {
    // Escaped payload text (e.g. &lt;img ... onerror=...&gt;) is inert; only
    // raw tags or attribute breakouts would be dangerous.
    assert.ok(!html.includes("<script"), "raw <script> in output");
    assert.ok(!html.includes("<img"), "raw <img> in output");
    assert.ok(!html.includes("<svg"), "raw <svg> in output");
    assert.ok(!html.includes("</div><script>"), "closing-tag breakout in output");
    assert.ok(!html.includes("</button><script>"), "closing-tag breakout in output");
    assert.ok(!html.includes('" onmouseover="'), "attribute breakout in output");
    assert.ok(!/style="[^"]*</.test(html), "markup inside style attribute");
  }
  const view = runView(obs, renderHelpers);
  assert.ok(view.includes("&lt;script&gt;"), "hostile text should appear escaped");
  assert.ok(view.includes("gate-failed-delivered") || obs.flags.length > 0);
});

test("demo runs are flagged simulated and record no tier calls", () => {
  const obs = derive(demo, { simulated: true });
  assert.equal(obs.simulated, true);
  assert.equal(obs.hasRuntimeEvidence, false);
  assert.ok(obs.tiers.every((t) => t.calls === 0));
  assert.equal(obs.usage.recorded, false);
  const view = runView(obs, renderHelpers);
  assert.match(view, /Simulated demo/);
  assert.match(view, /No recorded model calls/);
});

test("stream samples and recovery events preserve recorded outcomes and escape evidence", () => {
  const task = { team_id: "alpha", task_id: "t" };
  const events = [
    ["model_stream_progress", { agent_id: "worker", task_id: "t", trace_id: "<trace>", attempt: 1, chunks: 2, bytes: 81 }],
    ["autonomy_recovery_started", { ...task, attempt: 2 }],
    ["autonomy_recovery_result", { ...task, status: "blocked" }],
    ["autonomy_recovery_stalled", { ...task, reason: "<unresolved>" }],
    ["autonomy_recovery_refused", { team_id: "alpha", round: 3 }],
    ["issue_resolved", { task_id: "t", issue_id: "<issue>" }],
  ].map(([type, payload]) => ({ type, payload, timestamp: "2026-01-01T00:00:00Z" }));
  const rows = timeline({
    events,
    tasks: { t: { ...task, agent_id: "worker", spec: { objective: "Draw" } } },
  }, { rootId: "root", leadOf: (id) => id === "alpha" ? "lead" : null });
  const row = (type) => rows.find((r) => r.type === type);
  const line = (type) => evidenceLine(row(type), esc);
  const sample = row("Model stream progress");
  assert.equal(sample.kind, "call");
  assert.equal(sample.from, "worker");
  assert.equal(sample.text, "2 chunks · 81 bytes");
  assert.match(line(sample.type), /trace &lt;trace&gt;/);
  assert.doesNotMatch(line(sample.type), /in flight|tokens/);
  assert.equal(row("Recovery started").to, "worker");
  assert.match(line("Recovery started"), /attempt 2/);
  assert.equal(row("Recovery result").text, "Draw");
  assert.match(line("Recovery result"), /blocked/);
  assert.match(line("Recovery stalled"), /&lt;unresolved&gt;/);
  assert.equal(row("Recovery refused").text, "alpha · round 3");
  assert.equal(row("Recovery refused").to, null);
  assert.match(line("Issue resolved"), /&lt;issue&gt;/);
});
test("the timeline has a span for every call and tool, and says how many ran at once", () => {
  const at = (s) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
  const started = (id, agent, s) => ({ type: "model_call_started", timestamp: at(s), payload: { trace_id: id, agent_id: agent, alias: "m", attempt: 1 } });
  const nodes = ["a", "b", "c"].map((id) => ({ id, title: id, tier: 2, color: "#fff" }));
  const run = {
    events: [started("1", "a", 0), started("2", "b", 5), started("3", "c", 6)],
    call_logs: [{ trace_id: "1", agent_id: "a", alias: "m", attempt: 1, timestamp: at(10), latency_ms: 2000 }],
    tool_log: [
      { agent_id: "a", tool: "fs_write", ok: false, timestamp: at(4), duration_ms: 1000, detail: { path: "x.ts" } },
      { agent_id: "a", tool: "fs_read", ok: true, timestamp: at(1), duration_ms: 0, detail: { path: "y.ts", given: true } },
    ],
  };
  // The server is gone for c: its call never got a result and it isn't working.
  const view = lanes(run, nodes, { working: [{ agent_id: "b", state: "tool", tool: "run_command", target: "test", since: at(8) }] });
  const [a, b, c] = view.rows.map((r) => r.spans);
  assert.deepEqual(a.map((s) => [s.kind, s.to - s.from, s.failed, s.text]), [["model", 10000, false, "m"], ["edit", 1000, true, "Edited x.ts"]]);
  assert.deepEqual(b.map((s) => [s.kind, s.to, s.text]), [["model", undefined, "m"], ["command", undefined, "Running test"]]);
  assert.deepEqual(c, []);
  assert.deepEqual(view.steps.map(([, n]) => n), [1, 2, 1]);
  assert.equal(view.open, true);
  for (const name of readdirSync(resolve(here, "fixtures")).filter((f) => f.endsWith(".json"))) {
    const old = fixture(name), g = graph(old);
    for (const row of lanes(old, g.nodes, g.process).rows) for (const s of row.spans) assert.ok(s.to === undefined || s.to >= s.from, name);
  }
});
test("the timeline drops what a crash left open and shows checks that are running", () => {
  const at = (s) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
  const call = (id, s) => ({ type: "model_call_started", timestamp: at(s), payload: { trace_id: id, agent_id: "a", alias: "m", attempt: 1 } });
  const event = (type, s, payload = {}) => ({ type, timestamp: at(s), payload });
  const nodes = ["a", "review:checks"].map((id) => ({ id, title: id, tier: 2, color: "#fff" }));
  const log = { trace_id: "0", agent_id: "a", alias: "m", attempt: 1, timestamp: at(3), latency_ms: 1 };
  const run = {
    events: [call("0", 1), call("1", 4), event("gate_check_started", 4, { gates: ["old"] }), event("swarm_recovered", 60), call("2", 61)],
    call_logs: [log],
  };
  const spans = (working) => lanes(run, nodes, { working }).rows.map((r) => r.spans.map((s) => [(s.from - Date.parse(at(0))) / 1000, s.to && (s.to - Date.parse(at(0))) / 1000, s.kind, s.failed]));
  const view = lanes(run, nodes, { working: [{ id: "a", agent_id: "a" }] });
  assert.deepEqual(spans([{ id: "a", agent_id: "a" }]), [[[1, 3, "model", false], [61, undefined, "model", undefined]], []]);
  assert.equal(Math.max(...view.steps.map(([, n]) => n)), 1);

  run.events.push(event("gate_check_started", 70, { gates: ["build", "test"] }));
  const checking = { id: "review:checks", doing: "Running build, test", since: at(70) };
  assert.deepEqual(spans([checking])[1], [[70, undefined, "command", undefined]]);
  assert.equal(lanes(run, nodes, { working: [checking] }).open, true);
  run.events.push(event("gate_checked", 75, { gate_id: "build", passed: false }), event("gate_checked", 75, { gate_id: "test", passed: true }), { type: "gate_checked", timestamp: "?", payload: { gate_id: "odd" } });
  assert.deepEqual(spans([])[1], [[70, 75, "command", true]]);
  assert.equal(lanes(run, nodes, { working: [] }).open, false);
  assert.equal(lanes(run, nodes, { working: [] }).end, Date.parse(at(75)));
});
test("steps read as sentences and unknown tools keep their name", () => {
  assert.equal(liveStep({ state: "tool", tool: "fs_write", target: "a.ts" }), "Editing a.ts");
  assert.equal(liveStep({ tool: "fs_write", target: "a.ts" }), "Edited a.ts");
  assert.equal(liveStep({ state: "thinking" }), "");
  assert.equal(liveStep({ state: "thinking", steps: 1 }), "Thinking after 1 step");
  assert.equal(liveStep({ state: "tool", tool: "constructor" }), "Using constructor");
  assert.equal(liveStep(undefined), "");
});
test("an agent that depends on others names them until their work is accepted", () => {
  const run = structuredClone(demo);
  const [a, b] = Object.values(run.teams).flatMap((t) => t.specialists);
  const task = (id, agent, status, depends_on = []) => ({ task_id: id, agent_id: agent.agent_id, status, created_at: "2026-01-01", spec: { objective: id, depends_on } });
  run.tasks = { one: task("one", a, "running"), two: task("two", b, "pending_deps", ["one", "gone"]) };
  const line = () => stepLine(graph(run).nodes.find((n) => n.id === b.agent_id), esc);
  assert.match(line(), new RegExp(`Waiting for ${a.title}<`));
  run.tasks.one.status = "accepted";
  assert.equal(line(), "");
});
