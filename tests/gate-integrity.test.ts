import { it } from "node:test";
import { family } from "../src/swarm/review.js";
import type { SwarmConfig } from "../src/types.js";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { runAutonomousSwarm } from "../src/swarm/autonomy.js";
import { SwarmAdapterError } from "../src/types.js";
import type { RoleProfile } from "../src/types.js";
const floor = { min_teams: 1, min_specialists: 1 };
const profile: RoleProfile = {
  profile_id: "clarification", domain: "Editing", description: "Copy editing", keywords: ["clarification"],
  orchestrator_title: "Editor", orchestrator_persona: "Coordinate review.",
  team_templates: [{
    team_id: "copy", name: "Copy", lead_title: "Lead", lead_persona: "Lead editors.",
    mandate: "Proofread", specialists: [{ role_id: "editor", title: "Editor", persona: "Edit text.",
      skills: ["Editing"], typical_tasks: ["Edit"], outputs: ["Article"], default_count: 4 }],
    produces: ["Article"], consumes: [], optional: false, scale_rule: "four editors",
  }],
  cross_cutting_teams: [], integration_order: ["copy"],
  acceptance_gates: [{ gate_id: "quality", owner: "orchestrator", criteria: ["Reviewed"] }],
  min_staffing: { S: floor, M: floor, L: floor, XL: floor },
};
const init = {
  models: { local: { provider: "mock", model: "local" } },
  model_bindings: { tiers: { orchestrator: "local", team_lead: "local", specialist: "local" } },
  skip_validation_pings: true, budgets: { token_budget_total: 100000 },
};
const request = "Edit the article using UK spelling.";
const task = { specialist_role: "editor", objective: "Draft article", acceptance: ["Reviewed"], output_spec: "JSON" };
const pass = { gate_id: "quality", passed: true };
const fail = { ...pass, passed: false };
const human = { gate_id: "approval", passed: true };
const unknown = { gate_id: "unknown", passed: true };
const options = { request, profile_hint: profile.profile_id, complexity: "M" as const };

function setup(gate_results = [pass], requiresHuman = false, beforeExecution?: () => Promise<void>, skipTeam?: string, trace?: (tier: string, alias: string, review: boolean) => void) {
  const { registry } = createDefaultAdapterRegistry();
  registry.register(new MockAdapter("mock", async (req, _entry, ctx) => {
    const part = req.messages.at(-1)!.content[0];
    const text = part.type === "text" ? part.text : "";
    trace?.(ctx.tier, _entry.alias!, text.includes("REQUEST: REVIEW"));
    const reply = (json: Record<string, unknown>) => ({ json, text: JSON.stringify(json), usage: { input_tokens: 100, output_tokens: 100 } });
    if (ctx.tier === "orchestrator") {
      return reply(text.includes("REQUEST: PLAN") ? { action: "approve_suggested", rationale: "OK" } :
        { action: "deliver", gate_results, rationale: "Reviewed" });
    }
    if (ctx.tier === "team_lead") {
      if (skipTeam && ctx.team_id === skipTeam) return reply({ action: "complete", rationale: "No work yet" });
      if (text.includes("REQUEST: REVIEW")) return reply({ verdict: "accept", feedback: [], rationale: "OK" });
      return reply({ action: "dispatch_tasks", tasks: [task], rationale: "Edit" });
    }
    await beforeExecution?.();
    return reply({ status: "complete", deliverable: { result: "edited" }, assumptions: [], needs: [],
      self_check: { passed: true, notes: "check" } });
  }));
  const { coordinator } = createBuildingBlocksServer({ adapters: registry });
  const p = structuredClone(profile);
  if (requiresHuman) {
    for (const gate_id of [human.gate_id, "release"]) {
      p.acceptance_gates.push({ ...p.acceptance_gates[0], gate_id, requires_human: true });
    }
  }
  coordinator.profiles.register(p);
  return coordinator;
}

const invalid = [[pass, fail], [fail, pass], [pass, pass], [pass, unknown]];

it("manual gate validation rejects invalid plans and evidence without changing the swarm", async () => {
  const c = setup();
  const { swarm_id, suggested_plan } = await c.initSwarm({ ...init, ...options, limits: { require_gate_evidence: true } });
  const sw = c.getSwarm(swarm_id);
  const plan = suggested_plan!;
  const initial = JSON.stringify(sw);
  assert.throws(() => c.submitPlan({ ...plan, gates: [...plan.gates, ...plan.gates] }), /Duplicate gate_id/);
  assert.equal(JSON.stringify(sw), initial);
  c.submitPlan(plan);
  c.spawnTeam(swarm_id);
  const { task_id } = await c.dispatchTask({ swarm_id, team_id: "copy", specialist_role: "editor", task });
  await c.reviewTask({ swarm_id, task_id, verdict: "accept" });
  const before = JSON.stringify(sw);
  for (const gate_results of invalid) {
    assert.throws(() => c.mergeSwarm({ swarm_id, gate_results }), /Duplicate|Unknown/);
    assert.equal(JSON.stringify(sw), before);
  }
  assert.throws(() => c.mergeSwarm({ swarm_id, gate_results: [] }), /require_gate_evidence/);
  assert.equal(c.mergeSwarm({ swarm_id, gate_results: [pass] }).status, "delivered");
});

it("autonomous integration rejects the entire invalid decision, even with relaxed gates", async () => {
  for (const batch of invalid) {
    const c = setup(batch);
    const result = await runAutonomousSwarm(c, { ...options, init, strict_gates: false });
    assert.equal(result.status, "failed");
    const sw = c.getSwarm(result.swarm_id);
    assert.ok(sw.blackboard.issues.some(i => /Duplicate|Unknown/.test(i.summary)));
    assert.equal(sw.final?.gate_results[0].passed, false);
    assert.ok(!sw.events.some(e => e.type === "autonomy_integration_decision"));
  }
});

it("human approval validates all IDs before recording decisions or starting another round", async () => {
  const c = setup([pass], true);
  const first = await runAutonomousSwarm(c, { ...options, init });
  assert.equal(first.status, "awaiting_human");
  const { swarm_id } = first;
  const sw = c.getSwarm(swarm_id);
  const no = { ...human, passed: false };
  const second = await runAutonomousSwarm(c, { swarm_id, human_gate_results: [no] });
  assert.equal(second.status, "awaiting_human");
  assert.deepEqual(second.pending_human_gates.map(g => g.gate_id), ["release"]);
  const before = JSON.stringify(sw);
  for (const human_gate_results of [[human, no], [no, human], [human, unknown], [human, pass]]) {
    await assert.rejects(runAutonomousSwarm(c, { swarm_id, human_gate_results }), /Duplicate|Unknown|does not require/);
    assert.equal(JSON.stringify(sw), before);
  }
  const revision = [human, { gate_id: "release", passed: true }];
  assert.equal((await runAutonomousSwarm(c, { swarm_id, human_gate_results: revision })).status, "delivered");
});

it("failed autonomous gates survive attempts to replace the final or restart work", async () => {
  const c = setup([fail]);
  const { status, swarm_id } = await runAutonomousSwarm(c, { ...options, init });
  assert.equal(status, "terminated");
  const sw = c.getSwarm(swarm_id);
  assert.equal(sw.final?.gate_results[0].passed, false);
  const before = JSON.stringify(sw);
  assert.throws(() => c.mergeSwarm({ swarm_id }), /already final/);
  assert.throws(() => c.terminateSwarm(swarm_id, "replace"), /already final/);
  assert.throws(() => c.spawnTeam(swarm_id), /already final/);
  await assert.rejects(c.dispatchTask({ swarm_id, team_id: "copy", specialist_role: "editor", task }), /already final/);
  await assert.rejects(c.reviewTask({ swarm_id, task_id: Object.keys(sw.tasks)[0], verdict: "accept" }), /already final/);
  await assert.rejects(c.runQueued(swarm_id), /already final/);
  assert.equal(JSON.stringify(sw), before);
});

it("pending autonomous approvals cannot be replaced by explicit manual evidence", async () => {
  const c = setup([pass], true);
  const { status, swarm_id } = await runAutonomousSwarm(c, { ...options, init });
  assert.equal(status, "awaiting_human");
  const sw = c.getSwarm(swarm_id);
  const before = JSON.stringify(sw);
  const human_gate_results = [human, { gate_id: "release", passed: true }];
  assert.throws(() => c.mergeSwarm({ swarm_id, gate_results: [pass, ...human_gate_results] }), /autonomous swarm/);
  assert.throws(() => c.terminateSwarm(swarm_id), /autonomous swarm/);
  assert.equal(JSON.stringify(sw), before);
  assert.equal((await runAutonomousSwarm(c, { swarm_id, human_gate_results })).status, "delivered");
  const delivered = JSON.stringify(sw);
  await assert.rejects(runAutonomousSwarm(c, { swarm_id, human_gate_results }), /already final/);
  assert.throws(() => c.terminateSwarm(swarm_id), /already final/);
  assert.equal(JSON.stringify(sw), delivered);
});

it("manual failures survive omission, unrelated decisions and checkpoint resume until explicitly passed", async t => {
  const previous = process.env.BUILDING_BLOCKS_CHECKPOINT_DIR;
  const dir = mkdtempSync(join(tmpdir(), "manual-gate-"));
  process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.BUILDING_BLOCKS_CHECKPOINT_DIR;
    else process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const c = setup();
  const checkpoint_path = "failed.json";
  const { swarm_id, suggested_plan } = await c.initSwarm({ ...init, ...options, checkpoint_path });
  const plan = suggested_plan!;
  plan.gates.push({ ...plan.gates[0], gate_id: "other" });
  c.submitPlan(plan);
  c.spawnTeam(swarm_id);
  const { task_id } = await c.dispatchTask({ swarm_id, team_id: "copy", specialist_role: "editor", task });
  await c.reviewTask({ swarm_id, task_id, verdict: "accept" });
  const decision = { ...fail, notes: "Needs correction" };
  assert.throws(() => c.mergeSwarm({ swarm_id, gate_results: [decision] }), /Needs correction/);
  decision.passed = true;
  assert.throws(() => c.mergeSwarm({ swarm_id }), /Needs correction/);
  assert.throws(() => c.mergeSwarm({ swarm_id, gate_results: [{ gate_id: "other", passed: true }] }), /Needs correction/);
  assert.throws(() => c.mergeSwarm({ swarm_id, gate_results: [pass, unknown] }), /Unknown/);
  const saved = JSON.parse(readFileSync(join(dir, checkpoint_path), "utf8"));
  assert.deepEqual(saved.failed_gate_results, [{ ...fail, notes: "Needs correction" }]);
  const resumed = setup();
  await resumed.resumeSwarm(checkpoint_path);
  assert.throws(() => resumed.mergeSwarm({ swarm_id, gate_results: [] }), /Needs correction/);
  assert.equal(resumed.mergeSwarm({ swarm_id, gate_results: [pass] }).status, "delivered");
});

for (const action of ["merge", "terminate"] as const) {
  it(action + " waits for optional work, including the pump's initial queue and provider settlement", async () => {
    let release!: () => void;
    let started!: () => void;
    const running = new Promise<void>(resolve => { started = resolve; });
    const pause = new Promise<void>(resolve => { release = resolve; });
    let count = 0;
    const c = setup([pass], false, async () => {
      if (++count === 2) { started(); await pause; }
    });
    const { swarm_id, suggested_plan } = await c.initSwarm({ ...init, ...options });
    c.submitPlan(suggested_plan!);
    c.spawnTeam(swarm_id);
    const params = { swarm_id, team_id: "copy", specialist_role: "editor", task };
    const { task_id } = await c.dispatchTask(params);
    await c.reviewTask({ swarm_id, task_id, verdict: "accept" });
    const sw = c.getSwarm(swarm_id);
    const finish = () => action === "merge" ? c.mergeSwarm({ swarm_id }) : c.terminateSwarm(swarm_id);
    const pending = c.dispatchTask({ ...params, task: { ...task, optional: true } });
    try {
      assert.throws(finish, /queued or running/);
      await running;
      assert.throws(finish, /queued or running/);
      assert.equal(sw.final, undefined);
    } finally { release(); }
    const done = await pending;
    assert.equal(done.status, "awaiting_review");
    const final = finish();
    assert.equal(final.usage.total_tokens, 400);
    assert.equal(final.status, action === "merge" ? "delivered" : "partial_terminated");
    const snapshot = JSON.stringify(sw);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(JSON.stringify(sw), snapshot);
  });
}

it("checks minimum trust in preview, submission and actual merge evidence", async () => {
  const c = setup();
  const { swarm_id, suggested_plan } = await c.initSwarm({ ...init, ...options, minimum_gate_trust: "executable_or_human" });
  const plan = suggested_plan!;
  assert.match(c.previewPlan(swarm_id, plan).errors.join(), /minimum_gate_trust/);
  assert.throws(() => c.submitPlan({ ...plan, gates: [] }), /at least one gate/);
  plan.gates[0].requires_human = true;
  c.submitPlan(plan);
  c.spawnTeam(swarm_id);
  const { task_id } = await c.dispatchTask({ swarm_id, team_id: "copy", specialist_role: "editor", task });
  await c.reviewTask({ swarm_id, task_id, verdict: "accept" });
  const gate = c.getSwarm(swarm_id).blackboard.plan!.gates[0];
  gate.requires_human = false;
  assert.throws(() => c.mergeSwarm({ swarm_id, gate_results: [pass] }), /minimum_gate_trust/);
  gate.requires_human = true;
  assert.equal(c.mergeSwarm({ swarm_id, gate_results: [pass] }).gate_results[0].trust, "human_asserted");
});

it("resume needs the original trust policy, so deleting it from the file is caught", async () => {
  const c = setup();
  const checkpoint_path = `trust-${crypto.randomUUID()}.json`;
  const minimum_gate_trust = "executable";
  const { swarm_id, suggested_plan } = await c.initSwarm({ ...init, ...options, checkpoint_path, minimum_gate_trust });
  suggested_plan!.gates[0].requires_human = true;
  assert.throws(() => c.submitPlan(suggested_plan!), /minimum_gate_trust/);
  await assert.rejects(c.resumeSwarm(checkpoint_path), /minimum_gate_trust/);
  const sw = await c.resumeSwarm(checkpoint_path, { minimum_gate_trust });
  assert.equal(sw.swarm_id, swarm_id);
  const path = sw.checkpoint_path!;
  const json = JSON.parse(readFileSync(path, "utf8"));
  delete json.config.minimum_gate_trust;
  writeFileSync(path, JSON.stringify(json));
  await assert.rejects(c.resumeSwarm(checkpoint_path, { minimum_gate_trust }), /does not match/);
});

for (const scoped of [true, false]) it(`partial delivery propagates ${scoped ? "scoped gate" : "task"} failure downstream`, async () => {
  const c = setup();
  const { swarm_id, suggested_plan } = await c.initSwarm({ ...init, ...options, partial_delivery: true });
  const plan = suggested_plan!;
  plan.integration_order = ["copy", "source", "middle", "end"];
  plan.teams = plan.integration_order.map(team_id => ({ ...plan.teams[0], team_id }));
  plan.contracts = [{ contract_id: "link", from_team: "middle", to_team: "end", artifact: "draft", format: "text" }];
  if (scoped) {
    const gate = { ...plan.gates[0], gate_id: "source_ok", teams: ["source"] };
    assert.throws(() => c.submitPlan({ ...plan, gates: [{ ...gate, teams: ["unknown"] }] }), /unknown team/);
    assert.throws(() => c.submitPlan({ ...plan, gates: [{ ...plan.gates[0], teams: ["source"] }] }), /preserve/);
    plan.gates.push(gate);
  }
  c.submitPlan(plan);
  c.spawnTeam(swarm_id);
  async function work(team_id: string, depends_on: string[] = [], reject = false) {
    const { task_id } = await c.dispatchTask({ swarm_id, team_id, specialist_role: "editor", task: { ...task, depends_on } });
    await c.reviewTask({ swarm_id, task_id, verdict: reject ? "reject" : "accept" });
    return task_id;
  }
  await work("copy");
  const first = await work("source");
  await work("middle", [first]);
  await work("end");
  const gate_results = [pass];
  if (scoped) {
    gate_results.push({ gate_id: "source_ok", passed: false });
    assert.throws(() => c.mergeSwarm({ swarm_id, gate_results }), /source_ok/);
  } else await work("source", [], true);
  const final = c.terminateSwarm(swarm_id, "stop", { gate_results });
  assert.deepEqual(final.team_deliverables.map(t => t.team_id), ["copy"]);
  assert.equal(final.delivered, false);
  assert.equal(final.partial, true);
  assert.equal(final.missing_teams?.length, 3);
  const status = c.getStatus(swarm_id);
  assert.equal(status.delivered, false);
  assert.equal(status.partial, true);
  const report = status.partial_delivery as { missing: { team_id: string; reason: string }[] };
  assert.deepEqual(report.missing.map(t => t.team_id), ["source", "middle", "end"]);
  assert.match(report.missing[0].reason, scoped ? /source_ok/ : /rejected/);
  assert.match(report.missing[2].reason, /upstream: middle/);
});

it("keeps pending, failed and low-trust gates out of partial delivery", async () => {
  for (const humanRequired of [true, false]) {
    const c = setup(humanRequired ? [pass] : [fail], humanRequired);
    const r = await runAutonomousSwarm(c, { ...options, init: { ...init, partial_delivery: true }, max_integration_rounds: 1 });
    assert.equal(r.partial, false);
    assert.equal(r.delivered, false);
    assert.match(r.partial_delivery!.missing[0].reason, /Gate/);
  }
  const c = setup();
  const { swarm_id, suggested_plan } = await c.initSwarm({ ...init, ...options, partial_delivery: true,
    minimum_gate_trust: "executable_or_human" });
  suggested_plan!.gates[0].requires_human = true;
  c.submitPlan(suggested_plan!);
  c.spawnTeam(swarm_id);
  const { task_id } = await c.dispatchTask({ swarm_id, team_id: "copy", specialist_role: "editor", task });
  await c.reviewTask({ swarm_id, task_id, verdict: "accept" });
  c.getSwarm(swarm_id).blackboard.plan!.gates[0].requires_human = false;
  assert.deepEqual(c.terminateSwarm(swarm_id, "stop", { gate_results: [pass] }).team_deliverables, []);
  assert.equal(c.getStatus(swarm_id).partial, false);
});

it("resumes a verified partial result to full delivery without rerunning accepted work", async () => {
  const checkpoint_path = crypto.randomUUID() + ".json";
  const c = setup([pass], false, undefined, "second");
  const { swarm_id, suggested_plan } = await c.initSwarm({ ...init, ...options, checkpoint_path, partial_delivery: true });
  const plan = suggested_plan!;
  plan.teams.push({ ...plan.teams[0], team_id: "second" });
  plan.integration_order.push("second");
  plan.contracts = [];
  c.submitPlan(plan);
  c.spawnTeam(swarm_id);
  const r = await runAutonomousSwarm(c, { swarm_id, max_integration_rounds: 1 });
  assert.equal(r.status, "awaiting_human", r.failure_reason ?? "");
  assert.equal(r.delivered, false);
  assert.equal(r.partial, true);
  assert.equal(r.final, null);
  assert.deepEqual(r.partial_delivery!.teams.map(t => t.team_id), ["copy"]);
  assert.deepEqual(r.partial_delivery!.teams[0].artifacts[0].deliverable, { result: "edited" });
  const again = setup();
  await again.resumeSwarm(checkpoint_path);
  assert.equal(again.getStatus(swarm_id).partial, true);
  const full = await runAutonomousSwarm(again, { swarm_id, max_integration_rounds: 2 });
  assert.equal(full.status, "delivered", full.failure_reason ?? "");
  assert.equal(full.delivered, true);
  assert.equal(full.partial, false);
  assert.equal(full.calls_by_tier.specialist, 2);
});

it("leaves early termination unchanged by default", async () => {
  const c = setup([fail]);
  const r = await runAutonomousSwarm(c, { ...options, init, max_integration_rounds: 1 });
  assert.equal(r.status, "terminated");
  assert.equal(r.partial, false);
  assert.equal(r.partial_delivery, undefined);
  assert.equal(r.final!.team_deliverables.length, 1);
});

it("withholds interrupted or unverifiable work even when an older artifact exists", async () => {
  const c = setup();
  const { swarm_id, suggested_plan } = await c.initSwarm({ ...init, ...options, partial_delivery: true });
  c.submitPlan(suggested_plan!);
  c.spawnTeam(swarm_id);
  const { task_id } = await c.dispatchTask({ swarm_id, team_id: "copy", specialist_role: "editor", task });
  await c.reviewTask({ swarm_id, task_id, verdict: "accept" });
  const sw = c.getSwarm(swarm_id);
  sw.tasks[task_id].interrupted_at = new Date().toISOString();
  sw.tasks[task_id].status = "failed";
  const stop = c.terminateSwarm(swarm_id, "interrupted", { gate_results: [pass] });
  assert.equal(stop.partial, false);
  assert.deepEqual(stop.team_deliverables, []);
  assert.match(stop.missing_teams![0].reason, /interrupted/);
});

const strict = {
  ...init, review_policy: "different_family" as const,
  models: { ...init.models, other: { provider: "mock", model: "independent-v2" } },
};
const unavailable = () => { throw new SwarmAdapterError({ code: "model_not_found", message: "offline", retryable: false }); };

it("retains authors across revision and reassignment and labels host assertions", async () => {
  const c = setup();
  const { swarm_id, suggested_plan } = await c.initSwarm({ ...init, ...options });
  c.submitPlan(suggested_plan!);
  c.spawnTeam(swarm_id);
  const args = { swarm_id, team_id: "copy", specialist_role: "editor", task };
  const record = await c.dispatchTask(args);
  const { task_id, agent_id } = record;
  const review = { swarm_id, task_id, verdict: "accept" as const };
  await assert.rejects(c.reviewTask({ ...review, reviewer: agent_id }), /author/);
  await c.reviewTask({ ...review, verdict: "revise" });
  // No public reassignment operation. Simulate a handoff before the next execution.
  record.agent_id = c.getSwarm(swarm_id).teams.copy.specialists[1].agent_id;
  await c.dispatchTask({ ...args, task_id });
  for (const reviewer of [agent_id, record.agent_id]) await assert.rejects(c.reviewTask({ ...review, reviewer }), /author/);
  await c.reviewTask(review);
  assert.equal(record.reviews.length, 2);
  assert.equal(record.reviews[1].identity, "asserted");
  assert.equal(record.reviews[1].independent, false);
});

it("pauses before calling a lead who authored the work", async () => {
  const c = setup([pass], false, async () => {
    const sw = c.getSwarm(id);
    sw.teams.copy.lead!.agent_id = Object.values(sw.tasks)[0].agent_id;
  });
  const { swarm_id: id } = await c.initSwarm({ ...init, ...options });
  const result = await runAutonomousSwarm(c, { swarm_id: id });
  assert.equal(result.status, "awaiting_human");
  assert.match(result.notes.join(" "), /author/);
  assert.equal(Object.values(c.getSwarm(id).tasks)[0].reviews.length, 0);
});

it("rejects aliases of one model, unknown families and private-only infeasibility at creation", async () => {
  for (const models of [
    { ...init.models, duplicate: { ...init.models.local, family: "disguise" } },
    { ...init.models, duplicate: { provider: "mock", model: "local-2" } },
    { ...init.models, duplicate: { provider: "mock", model: "unknown" } },
  ]) await assert.rejects(setup().initSwarm({ ...strict, ...options, models }), /No eligible/);
  await assert.rejects(setup().initSwarm({ ...strict, ...options, privacy: { default_private: true },
    models: { ...strict.models, local: { ...init.models.local, tags: ["private"] } } }), /No eligible/);
});

it("uses the producing fallback family, records the review and enforces policy on resume", async () => {
  const checkpoint_path = crypto.randomUUID() + ".json";
  const c = setup([pass], false, undefined, undefined, (tier, alias) => {
    if (tier === "specialist" && alias === "local") unavailable();
  });
  const r = await runAutonomousSwarm(c, { ...options, init: { ...strict, checkpoint_path, fallbacks: { local: ["other"] } } });
  assert.equal(r.status, "delivered", r.failure_reason ?? "");
  const record = Object.values(c.getSwarm(r.swarm_id).tasks)[0];
  assert.equal(record.authors![0].family, "mock:independent");
  const review = record.reviews[0];
  assert.equal(review.reviewer, "copy_lead");
  assert.equal(review.model_alias, "local");
  assert.equal(review.family, "mock:local");
  assert.equal(review.identity, "runtime");
  assert.equal(review.independent, true);
  assert.deepEqual(c.getStatus(r.swarm_id).reviews, { total: 1, independent: 1, different_family: 1 });
  const [event] = c.eventPage(r.swarm_id, 0, 10, "review_recorded").events;
  assert.equal(event.payload.family, "mock:local");
  await assert.rejects(setup().resumeSwarm(checkpoint_path), /review_policy/);
  await assert.rejects(runAutonomousSwarm(c, { swarm_id: r.swarm_id, init: { review_policy: "different_agent" } }), /review_policy/);
  const restored = await setup().resumeSwarm(checkpoint_path, { review_policy: strict.review_policy });
  assert.deepEqual(restored.tasks[record.task_id].reviews, record.reviews);
  const path = restored.checkpoint_path!;
  const saved = JSON.parse(readFileSync(path, "utf8"));
  delete saved.tasks[record.task_id].authors;
  writeFileSync(path, JSON.stringify(saved));
  await assert.rejects(setup().resumeSwarm(checkpoint_path, { review_policy: strict.review_policy }), /Missing independent review/);
});

it("refuses host verdicts under strict policy", async () => {
  const c = setup();
  const { swarm_id, suggested_plan } = await c.initSwarm({ ...strict, ...options });
  c.submitPlan(suggested_plan!);
  c.spawnTeam(swarm_id);
  const { task_id } = await c.dispatchTask({ swarm_id, team_id: "copy", specialist_role: "editor", task });
  await assert.rejects(c.reviewTask({ swarm_id, task_id, verdict: "accept" }), /runtime review/);
});

it("pauses when review fallback is the author, outside the pool or over the assisted ceiling", async () => {
  const calls: string[] = [];
  const c = setup([pass], false, undefined, undefined, (_tier, alias, review) => {
    if (review) { calls.push(alias); unavailable(); }
  });
  const r = await runAutonomousSwarm(c, { ...options, init: {
    ...strict, model_selection: "assisted", model_pool: ["local", "other", "expensive"],
    models: { ...strict.models, outside: { provider: "mock", model: "outside" }, expensive: { provider: "mock", model: "costly" } },
    budgets: { ...init.budgets, cost_ceiling: 10, cost_units: { expensive: { in: 100, out: 100 } } },
    fallbacks: { other: ["local", "outside", "expensive"] }, global_default: "local",
    model_bindings: { tiers: { ...init.model_bindings.tiers, team_lead: "other" } },
  } });
  assert.equal(r.status, "awaiting_human", r.failure_reason ?? "");
  assert.deepEqual(calls, ["other"]);
  assert.match(r.notes.join(" "), /No eligible/);
  assert.equal(Object.values(c.getSwarm(r.swarm_id).tasks)[0].status, "awaiting_review");
});

it("does not count out-of-pool or unaffordable aliases as the only alternative", async () => {
  for (const model_pool of [["local"], ["local", "other"]]) {
    await assert.rejects(setup().initSwarm({ ...strict, ...options, model_selection: "assisted", model_pool,
      budgets: { cost_ceiling: 1, cost_units: { other: { in: 20, out: 20 } } } }), /No eligible/);
  }
});

it("resumes after reviewer outage with the same task and a permitted fallback", async () => {
  const checkpoint_path = crypto.randomUUID() + ".json";
  const c = setup([pass], false, undefined, undefined, (_tier, _alias, review) => {
    if (review) unavailable();
  });
  const first = await runAutonomousSwarm(c, { ...options, init: { ...strict, checkpoint_path,
    models: { ...strict.models, third: { provider: "mock", model: "opaque", family: "Reviewer" } },
    fallbacks: { other: ["local", "third"] },
    model_bindings: { tiers: { ...init.model_bindings.tiers, team_lead: "other" } },
  } });
  assert.equal(first.status, "awaiting_human");
  const again = setup([pass], false, undefined, undefined, (_tier, alias, review) => {
    if (review && alias === "other") unavailable();
  });
  const sw = await again.resumeSwarm(checkpoint_path, { review_policy: strict.review_policy });
  const result = await runAutonomousSwarm(again, { swarm_id: first.swarm_id });
  assert.equal(result.status, "delivered", result.failure_reason ?? "");
  assert.equal(result.calls_by_tier.specialist, 1);
  const record = Object.values(sw.tasks)[0];
  assert.equal(record.reviews[0].model_alias, "third");
  assert.equal(record.reviews[0].family, "reviewer");
  assert.equal(record.reviews[0].different_family, true);
});

it("withholds only the covered team for pending or unverified scoped gates", async () => {
  for (const requires_human of [false, true]) {
    const c = setup();
    const { swarm_id, suggested_plan: p } = await c.initSwarm({ ...init, ...options, partial_delivery: true });
    p!.teams.push({ ...p!.teams[0], team_id: "second" });
    p!.integration_order.push("second");
    p!.gates.push({ ...p!.gates[0], gate_id: "extra", teams: ["second"], requires_human });
    c.submitPlan(p!);
    c.spawnTeam(swarm_id);
    const r = await runAutonomousSwarm(c, { swarm_id, max_integration_rounds: 1 });
    assert.equal(r.delivered, false);
    assert.deepEqual(r.partial_delivery!.teams.map(t => t.team_id), ["copy"]);
    assert.deepEqual(r.partial_delivery!.missing.map(t => t.team_id), ["second"]);
  }
});

it("does not send a private review to an untagged model", async () => {
  const calls: string[] = [];
  const c = setup([pass], false, undefined, undefined, (_tier, alias, review) => {
    if (review) calls.push(alias);
  });
  const { swarm_id, suggested_plan } = await c.initSwarm({ ...options, ...strict,
    models: { ...strict.models, local: { ...init.models.local, tags: ["private"] } } });
  c.submitPlan(suggested_plan!);
  c.spawnTeam(swarm_id);
  const record = await c.dispatchTask({ swarm_id, team_id: "copy", specialist_role: "editor", task: { ...task, private: true } });
  const r = await runAutonomousSwarm(c, { swarm_id });
  assert.equal(r.status, "awaiting_human");
  assert.equal(record.status, "awaiting_review");
  assert.deepEqual(calls, []);
});

it("treats one vendor as one family and lets a gateway entry name its own", () => {
  const config = { models: {
    gpt: { provider: "openai", model: "gpt-5" }, o3: { provider: "openai", model: "o3" },
    claude: { provider: "anthropic", model: "claude-opus" },
    gateway: { provider: "openai_compatible", model: "gpt-5" },
    named: { provider: "openai_compatible", model: "gpt-5-mini", family: "OpenAI" },
  } } as unknown as SwarmConfig;
  assert.deepEqual(Object.keys(config.models).map(a => family(config, a)), ["openai", "openai", "anthropic", null, "openai"]);
});
