import fs from "node:fs";
import { checkpointBaseDir } from "../src/swarm/coordinator.js";
import path from "node:path";
import { it } from "node:test";
import assert from "node:assert/strict";
import { MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { runAutonomousSwarm } from "../src/swarm/autonomy.js";
import type { RoleProfile, SwarmPlan } from "../src/types.js";
const floor = { min_teams: 1, min_specialists: 4 };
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
const options = { request, profile_hint: profile.profile_id, complexity: "M" as const };

function setup(change: (plan: SwarmPlan) => void = () => {}, mutate?: (text: string, decision: Record<string, unknown>) => void) {
  const { registry } = createDefaultAdapterRegistry();
  registry.register(new MockAdapter("mock", async (req, _entry, ctx) => {
    const part = req.messages.at(-1)!.content[0];
    const text = part.type === "text" ? part.text : "";
    const reply = (json: Record<string, unknown>) => {
      if (ctx.tier !== "specialist") mutate?.(text, json);
      return { json, text: JSON.stringify(json), usage: { input_tokens: 100, output_tokens: 100 } };
    };
    if (ctx.tier === "orchestrator") {
      if (text.includes("REQUEST: PLAN")) {
        const { suggested_plan: plan } = JSON.parse(text.split("# CONTEXT (JSON)\n")[1]);
        change(plan);
        return reply({ action: "submit_plan", plan, rationale: "Tailored plan" });
      }
      return reply({ action: "deliver", gate_results: [pass], rationale: "Reviewed" });
    }
    if (ctx.tier === "team_lead") {
      if (text.includes("REQUEST: REVIEW")) return reply({ verdict: "accept", feedback: [], rationale: "OK" });
      return reply({ action: "dispatch_tasks", tasks: [task], rationale: "Edit" });
    }
    return reply({ status: "complete", deliverable: { result: "edited" }, assumptions: [], needs: [],
      self_check: { passed: true, notes: "check" } });
  }));
  const { coordinator } = createBuildingBlocksServer({ adapters: registry });
  const p = structuredClone(profile);
  p.acceptance_gates.push({ ...p.acceptance_gates[0], gate_id: "approval", requires_human: true });
  coordinator.profiles.register(p);
  return coordinator;
}

const changes: Record<string, (plan: SwarmPlan) => void> = {
  "removed human approval": p => { p.gates[1].requires_human = false; },
  "a duplicate gate without human approval": p => { p.gates.push({ ...p.gates[1], requires_human: false }); },
  "wrong profile": p => { p.profile_id = "missing"; },
  "changed complexity": p => { p.complexity = "S"; },
  "invalid complexity": p => { Object.assign(p, { complexity: "FAKE" }); },
  "understaffed team": p => { p.teams[0].specialists[0].count = 1; },
  "invalid count": p => { p.teams[0].specialists[0].count = 4.5; },
  "malformed contract": p => { Object.assign(p, { contracts: [{ contract_id: "incomplete" }] }); },
  "invalid human flag": p => { Object.assign(p.gates[1], { requires_human: "false" }); },
  "invalid optional flag": p => { Object.assign(p.teams[0], { optional: "false" }); },
  "foreign swarm": p => { p.swarm_id = "another"; },
};

for (const [name, change] of Object.entries(changes)) {
  it("rejects autonomous submit_plan before spawn for " + name, async () => {
    const c = setup(change);
    const result = await runAutonomousSwarm(c, { ...options, init });
    assert.equal(result.status, "failed");
    const sw = c.getSwarm(result.swarm_id);
    assert.equal(sw.blackboard.plan, undefined);
    assert.equal(Object.keys(sw.tasks).length, 0);
  });
}

it("puts back whatever a submitted plan leaves out of a required gate", async () => {
  for (const change of [
    (p: SwarmPlan) => { p.gates = []; },
    (p: SwarmPlan) => { p.gates[0].criteria = ["Extra"]; p.gates[0].teams = ["copy"]; p.gates[0].phase = "REVIEW"; },
    (p: SwarmPlan) => { p.gates[1].owner = "team_lead"; delete p.gates[1].requires_human; },
  ]) {
    const c = setup(change);
    const r = await runAutonomousSwarm(c, { ...options, init });
    assert.equal(r.status, "awaiting_human", r.failure_reason ?? "");
    assert.equal(r.decision_retries, 0);
    const [quality, approval] = c.getSwarm(r.swarm_id).blackboard.plan!.gates;
    assert.equal(quality.owner, "orchestrator");
    assert.ok(quality.criteria.includes("Reviewed"));
    assert.equal(quality.teams, undefined);
    assert.equal(quality.phase, undefined);
    assert.equal(approval.owner, "orchestrator");
    assert.equal(approval.requires_human, true);
  }
});

it("preserves a valid model plan and pending approval across rejected replanning", async () => {
  const c = setup();
  const r = await runAutonomousSwarm(c, { ...options, init });
  assert.equal(r.status, "awaiting_human");
  const sw = c.getSwarm(r.swarm_id);
  const before = JSON.stringify(sw);
  assert.throws(() => c.submitPlan({ ...sw.blackboard.plan!, gates: [] }), /autonomous/);
  assert.equal(JSON.stringify(sw), before);
  assert.equal((await runAutonomousSwarm(c, { swarm_id: r.swarm_id,
    human_gate_results: [{ gate_id: "approval", passed: true }] })).status, "delivered");
});

it("manual plans may change before spawn but cannot reuse prior work", async () => {
  const c = setup();
  const { swarm_id, suggested_plan } = await c.initSwarm({ ...init, ...options });
  const plan = suggested_plan!;
  c.submitPlan(plan);
  plan.teams[0].mandate = "Revise";
  c.submitPlan(plan);
  c.spawnTeam(swarm_id);
  assert.throws(() => c.submitPlan(plan), /frozen/);
  const { task_id } = await c.dispatchTask({ swarm_id, team_id: "copy", specialist_role: "editor", task });
  await c.reviewTask({ swarm_id, task_id, verdict: "accept" });
  assert.throws(() => c.submitPlan({ ...plan, gates: [] }), /frozen/);
});

it("checks mission requirements on continuation even if the profile registry changes", async () => {
  const c = setup();
  const { swarm_id, suggested_plan } = await c.initSwarm({ ...init, ...options });
  const plan = suggested_plan!;
  c.profiles.register({ ...profile, min_staffing: undefined, acceptance_gates: [] });
  plan.teams[0].specialists[0].count = 1;
  plan.profile_id = "missing";
  assert.throws(() => c.submitPlan(plan, { strict_staffing: true }), /below recommended minimum/);
  plan.profile_id = profile.profile_id;
  c.submitPlan(plan);
  await assert.rejects(runAutonomousSwarm(c, { swarm_id }), /below recommended minimum/);
  plan.teams[0].specialists[0].count = 4;
  plan.gates = [];
  c.submitPlan(plan);
  await assert.rejects(runAutonomousSwarm(c, { swarm_id }), /required gate/);
  assert.equal(c.getSwarm(swarm_id).call_logs.length, 0);
});

it("repairs all four decisions before applying messages, dispatch, review or gate results", async () => {
  const calls = new Map<string, number>();
  const prompts: string[] = [];
  const c = setup(undefined, (text, d) => {
    const kind = text.split("\n")[0];
    calls.set(kind, (calls.get(kind) ?? 0) + 1);
    if (calls.get(kind) !== 1) { prompts.push(text); return; }
    if (kind.endsWith("PLAN")) (d.plan as SwarmPlan).integration_order = [];
    if (kind.endsWith("DECOMPOSE")) d.tasks = [{ ...task, depends_on: ["unknown-private"] }];
    if (kind.endsWith("REVIEW")) delete d.feedback;
    if (kind.endsWith("INTEGRATE")) d.gate_results = [pass, pass];
    if (!kind.endsWith("REVIEW")) d.messages = [{ to: "orchestrator", body: "rejected batch" }];
  });
  const r = await runAutonomousSwarm(c, { ...options, init });
  assert.equal(r.status, "awaiting_human", r.failure_reason ?? "");
  assert.equal(r.decision_retries, 4);
  assert.deepEqual([...calls.values()], [2, 2, 2, 2]);
  for (const [i, pattern] of [/missing: copy/, /Unknown depends_on/, /feedback/, /Duplicate gate_id/].entries()) {
    assert.match(prompts[i], pattern);
  }
  const sw = c.getSwarm(r.swarm_id);
  assert.equal(Object.values(sw.tasks).length, 1);
  assert.equal(Object.values(sw.tasks)[0].reviews.length, 1);
  assert.ok(!sw.blackboard.messages.some(m => m.body === "rejected batch"));
  const events = sw.events.filter(e => e.type === "autonomy_decision_retry");
  assert.equal(events.length, 4);
  assert.doesNotMatch(JSON.stringify(events), /unknown-private/);
});

for (const extra of [{ tools: ["fs_write"] }, { permissions: {} }, { budgets: {} }, { minimum_gate_trust: null }]) {
  it("never repairs forbidden " + Object.keys(extra)[0] + " even alongside a missing field", async () => {
    const c = setup(undefined, (_, d) => { delete d.rationale; Object.assign(d, extra); });
    const r = await runAutonomousSwarm(c, { ...options, init });
    assert.equal(r.total_model_calls, 1);
    assert.match(r.failure_reason!, /1 attempt.*Unauthorized/);
    assert.equal(r.decision_retries, 0);
  });
}

it("a model's claim about a human gate never approves it or ends the run", async () => {
  const c = setup(undefined, (_, d) => {
    if (d.action === "deliver") d.gate_results = [pass, { gate_id: "approval", passed: true }];
  });
  const r = await runAutonomousSwarm(c, { ...options, init });
  assert.equal(r.status, "awaiting_human", r.failure_reason ?? "");
  assert.equal(r.gate_results!.find(g => g.gate_id === "approval")!.passed, false);
  assert.equal(r.delivered, false);
});

it("corrects ordinary slips: an extra field, a mistyped action and a wrong complexity", async () => {
  const slips: ((d: Record<string, unknown>) => void)[] = [
    d => { d.confidence = 0.9; }, d => { d.action = "approve"; }, d => { (d.plan as SwarmPlan).complexity = "XL"; },
  ];
  for (const slip of slips) {
    let first = true;
    const c = setup(undefined, (_, d) => { if (first) { first = false; slip(d); } });
    const r = await runAutonomousSwarm(c, { ...options, init });
    assert.equal(r.status, "awaiting_human", r.failure_reason ?? "");
    assert.equal(r.decision_retries, slip === slips[0] ? 0 : 1);
  }
});

it("a message the rules reject is dropped without failing the decision", async () => {
  const c = setup(undefined, (_, d) => {
    if (d.action === "dispatch_tasks") d.messages = [{ to: "nobody", body: "hello" }];
  });
  const r = await runAutonomousSwarm(c, { ...options, init });
  assert.equal(r.status, "awaiting_human", r.failure_reason ?? "");
  assert.equal(r.decision_retries, 0);
  assert.ok(c.getSwarm(r.swarm_id).blackboard.issues.some(x => /rejected by messaging rules/.test(x.summary ?? JSON.stringify(x))));
});

it("moves to the fallback model when a correction is still malformed", async () => {
  const c = setup();
  const good = c.adapters.get("mock")!.complete.bind(c.adapters.get("mock"));
  const seen: string[] = [];
  c.adapters.get("mock")!.complete = async (req, entry, ctx) => {
    if (ctx.tier === "orchestrator") seen.push(entry.model!);
    if (entry.model === "weak") return { ...(await good(req, entry, ctx)), json: {}, text: "{}" };
    return good(req, entry, ctx);
  };
  const [[, base]] = Object.entries(init.models);
  const r = await runAutonomousSwarm(c, { ...options, init: { ...init,
    models: { ...init.models, weak: { ...base, model: "weak" }, strong: { ...base, model: "strong" } },
    fallbacks: { weak: ["strong"] },
    model_bindings: { ...init.model_bindings, tiers: { ...init.model_bindings?.tiers,
      orchestrator: "weak" } },
  } as never });
  assert.equal(r.status, "awaiting_human", r.failure_reason ?? "");
  assert.deepEqual(seen.slice(0, 3), ["weak", "weak", "strong"]);
});

it("counts a crash during repair and admits only the remaining attempt", async () => {
  const file = crypto.randomUUID() + ".json";
  const copy = crypto.randomUUID() + ".json";
  let count = 0;
  const c = setup(p => {
    if (++count === 2) fs.copyFileSync(path.join(checkpointBaseDir(), file), path.join(checkpointBaseDir(), copy));
    p.integration_order = [];
  });
  const first = await runAutonomousSwarm(c, { ...options, init: { ...init, checkpoint_path: file } });
  assert.match(first.failure_reason!, /3 attempt/);
  let remaining = 0;
  const other = setup(p => { remaining++; p.integration_order = []; });
  const { swarm_id } = await other.resumeSwarm(copy);
  const result = await runAutonomousSwarm(other, { swarm_id });
  assert.equal(remaining, 1);
  assert.match(result.failure_reason!, /3 attempt/);
  assert.equal(result.decision_retries, 2);
});

it("does not bypass the admission cap to repair a plan", async () => {
  const c = setup(p => { p.integration_order = []; });
  const result = await runAutonomousSwarm(c, { ...options, init, max_model_calls: 1 });
  assert.equal(result.status, "call_cap_reached");
  assert.equal(result.total_model_calls, 1);
  assert.equal(result.decision_retries, 0);
});

it("never retries a cross-team dispatch mixed with an invalid task", async () => {
  const c = setup(p => {
    p.teams.push({ ...p.teams[0], team_id: "second" });
    p.integration_order.push("second");
  }, (text, d) => {
    if (d.action !== "dispatch_tasks") return;
    const { team_id } = JSON.parse(text.split("# CONTEXT (JSON)\n")[1]);
    if (team_id === "copy") d.tasks = [{ agent_id: "second_editor_1" }];
    else Object.assign(d, { action: "complete", tasks: [] });
  });
  const r = await runAutonomousSwarm(c, { ...options, init });
  assert.match(r.failure_reason!, /another team's specialist/);
  assert.equal(r.decision_retries, 0);
  assert.equal(r.tasks.total, 0);
});

it("honors abort before admitting a correction", async () => {
  const stop = new AbortController();
  const c = setup(p => { p.integration_order = []; stop.abort(); });
  const r = await runAutonomousSwarm(c, { ...options, init, abort: stop.signal });
  assert.equal(r.total_model_calls, 1);
  assert.equal(r.decision_retries, 0);
  assert.match(r.failure_reason!, /Aborted/);
});

it("repairs duplicate assignments before dispatch", async () => {
  let first = true;
  const c = setup(undefined, (_, d) => {
    if (d.action === "dispatch_tasks" && first) { first = false; d.tasks = [task, task]; }
  });
  const r = await runAutonomousSwarm(c, { ...options, init });
  assert.equal(r.decision_retries, 1);
  assert.equal(r.calls_by_tier.specialist, 1);
  assert.equal(r.tasks.total, 1);
});
