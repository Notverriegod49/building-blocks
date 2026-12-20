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

function setup(change: (plan: SwarmPlan) => void = () => {}) {
  const { registry } = createDefaultAdapterRegistry();
  registry.register(new MockAdapter("mock", async (req, _entry, ctx) => {
    const part = req.messages.at(-1)!.content[0];
    const text = part.type === "text" ? part.text : "";
    const reply = (json: Record<string, unknown>) => ({ json, text: JSON.stringify(json), usage: { input_tokens: 100, output_tokens: 100 } });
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
  "removed gates": p => { p.gates = []; },
  "changed criteria": p => { p.gates[0].criteria = []; },
  "removed human approval": p => { p.gates[1].requires_human = false; },
  "changed owner": p => { p.gates[1].owner = "team_lead"; },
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
