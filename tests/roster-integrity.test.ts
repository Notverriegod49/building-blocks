import { after, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { runAutonomousSwarm } from "../src/swarm/autonomy.js";
import type { RoleProfile } from "../src/types.js";

const dir = mkdtempSync(join(tmpdir(), "roster-"));
process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = dir;
after(() => rmSync(dir, { recursive: true, force: true }));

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
function setup(agent_id?: string) {
  const { registry } = createDefaultAdapterRegistry();
  const mock = new MockAdapter("mock", async (_req, _entry, ctx) => {
    const json = ctx.tier === "orchestrator" ? { action: "approve_suggested", rationale: "OK" }
      : ctx.tier === "team_lead" ? { action: "dispatch_tasks", tasks: [{ ...task, agent_id }], rationale: "Edit" }
      : { status: "complete", deliverable: { text: "edited" }, assumptions: [], needs: [],
          self_check: { passed: true, notes: "checked" } };
    return { json, text: JSON.stringify(json), usage: { input_tokens: 1600, output_tokens: 400 } };
  });
  registry.register(mock);
  const { coordinator: c } = createBuildingBlocksServer({ adapters: registry });
  c.profiles.register(profile);
  return { c, mock };
}

const input = { ...init, request, profile_hint: profile.profile_id, complexity: "M" as const };
async function fixture() {
  const { c } = setup();
  const { swarm_id, suggested_plan } = await c.initSwarm(input);
  const plan = suggested_plan!;
  const dispatch = { swarm_id, team_id: "copy", specialist_role: "editor", task };
  return { c, plan, dispatch, swarm_id };
}

it("rejects incomplete, duplicated and unknown integration entries before storing a plan", async () => {
  const { c, plan } = await fixture();
  plan.teams.push({ ...plan.teams[0], team_id: "must" });
  for (const integration_order of [[], ["copy"], ["copy", "copy"], ["copy", "ghost"], ["copy", "must", "copy"]]) {
    assert.throws(() => c.submitPlan({ ...plan, integration_order }), /integration_order/);
  }
  c.submitPlan({ ...plan, integration_order: ["must", "copy"] });
});

it("rejects repeated groups and collisions across underscore-delimited team and role names", async () => {
  const { c, plan } = await fixture();
  const group = plan.teams[0].specialists[0];
  group.count = 2;
  plan.teams[0].specialists.push({ ...group });
  assert.throws(() => c.submitPlan(plan), /Duplicate generated agent_id/);
  plan.teams[0].specialists = [{ ...group, role_id: "chief_editor" }];
  plan.teams.push({ ...plan.teams[0], team_id: "copy_chief", specialists: [group] });
  plan.integration_order.push("copy_chief");
  assert.throws(() => c.submitPlan(plan), /copy_chief_editor_1/);
});

it("checks explicit roles and idempotent assignments before enqueueing", async () => {
  const { c, plan, dispatch, swarm_id } = await fixture();
  c.submitPlan(plan);
  c.spawnTeam(swarm_id);
  const args = { ...dispatch, agent_id: "copy_editor_1", execute: false, task_id: "fixed" };
  await assert.rejects(c.dispatchTask({ ...args, specialist_role: "writer" }), /role/);
  await assert.rejects(c.dispatchTask({ ...args, agent_id: "" }), /agent_id/);
  const first = await c.dispatchTask(args);
  await assert.rejects(c.dispatchTask({ ...args, agent_id: "copy_editor_2" }), /belongs/);
  await assert.rejects(c.dispatchTask({ ...args, specialist_role: "writer" }), /role/);
  assert.equal(await c.dispatchTask(args), first);
});

it("checks every required team after resuming an old partial order", async () => {
  const { c, plan, dispatch, swarm_id } = await fixture();
  plan.teams.push({ ...plan.teams[0], team_id: "must" });
  plan.integration_order.push("must");
  c.submitPlan(plan);
  c.spawnTeam(swarm_id);
  const first = await c.dispatchTask(dispatch);
  await c.reviewTask({ swarm_id, task_id: first.task_id, verdict: "accept" });
  const saved = structuredClone(c.getSwarm(swarm_id));
  saved.blackboard.plan!.integration_order = ["copy", "copy"];
  writeFileSync(join(dir, "old.json"), JSON.stringify(saved));
  const { c: resumed } = setup();
  await resumed.resumeSwarm("old.json");
  assert.throws(() => resumed.mergeSwarm({ swarm_id }), /must/);
  const second = await resumed.dispatchTask({ ...dispatch, team_id: "must" });
  await resumed.reviewTask({ swarm_id, task_id: second.task_id, verdict: "accept" });
  const result = resumed.mergeSwarm({ swarm_id });
  assert.deepEqual(result.integration_order, ["copy", "must"]);
  assert.deepEqual(result.team_deliverables.map((t) => t.team_id), ["copy", "must"]);
});

it("an autonomous lead cannot silently substitute a specialist for an unknown ID", async () => {
  const { c, mock } = setup("unknown");
  const result = await runAutonomousSwarm(c, { request, init, profile_hint: profile.profile_id, complexity: "M" });
  assert.notEqual(result.status, "delivered");
  assert.ok(c.getSwarm(result.swarm_id).blackboard.issues.some((issue) =>
    issue.summary.includes('agent_id "unknown" does not match role "editor"')));
  assert.equal(mock.calls.filter((call) => call.ctx.tier === "specialist").length, 0);
});
