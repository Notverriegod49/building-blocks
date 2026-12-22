import { it } from "node:test";
import assert from "node:assert/strict";
import { MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { runAutonomousSwarm } from "../src/swarm/autonomy.js";
import { getAutonomyState, type LeadTask } from "../src/swarm/autonomy-runtime.js";
import type { RoleProfile } from "../src/types.js";

const floor = { min_teams: 1, min_specialists: 1 };
const profile: RoleProfile = {
  profile_id: "copy-editing", domain: "Editing", description: "Copy editing", keywords: ["copy-editing"],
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
const evidence = [{ gate_id: "quality", passed: true, notes: "Reviewed" }];

const options = { request, profile_hint: profile.profile_id, complexity: "M" as const };


function setup(batch: LeadTask[], mode: "first" | "rework" | "pause" = "first") {
  const { registry } = createDefaultAdapterRegistry();
  let integrations = 0;
  const mock = new MockAdapter("mock", async (req, _, ctx) => {
    const part = req.messages.at(-1)!.content[0];
    const text = part.type === "text" ? part.text : "";
    const out = (json: object) => ({ json, text: JSON.stringify(json), usage: { input_tokens: 100, output_tokens: 100 } });
    if (ctx.tier === "orchestrator") {
      if (text.includes("REQUEST: PLAN")) return out({ action: "approve_suggested", rationale: "OK" });
      if (++integrations === 1 && mode === "rework") {
        return out({ action: "rework", rework: [{ team_id: "copy", instruction: "Expand" }], rationale: "More" });
      }
      if (integrations === 1 && mode === "pause") return out({ action: "escalate_human", rationale: "Check" });
      return out({ action: "deliver", gate_results: evidence, rationale: "OK" });
    }
    if (ctx.tier === "team_lead") {
      if (text.includes("REQUEST: REVIEW")) return out({ verdict: "accept", feedback: [], rationale: "OK" });
      const tasks = mode === "rework" && !integrations ? [task] : batch;
      return out({ action: "dispatch_tasks", tasks, rationale: "Edit" });
    }
    return out({ status: "complete", deliverable: { edited: true }, assumptions: [], needs: [],
      self_check: { passed: true, notes: "OK" } });
  });
  registry.register(mock);
  const { coordinator: c } = createBuildingBlocksServer({ adapters: registry });
  c.profiles.register(profile);
  return { c, mock, run: () => runAutonomousSwarm(c, { ...options, init, strict_gates: false }) };
}

const invalid: Record<string, LeadTask[]> = {
  oversized: Array.from({ length: 9 }, () => task),
  role: [task, { ...task, specialist_role: "ghost" }],
  agent: [task, { ...task, agent_id: "ghost" }],
  missing: [task, { ...task, depends_on_local: [2] }],
  external: [task, { ...task, depends_on: ["constructor"] }],
  self: [task, { ...task, depends_on_local: [1] }],
  cycle: [task, { ...task, depends_on_local: [2] }, { ...task, depends_on_local: [1] }],
  empty: [],
};
for (const [name, batch] of Object.entries(invalid)) {
  for (const mode of ["first", "rework"] as const) {
    it("rejects " + name + " in " + mode + " before dispatching any part of the batch", async () => {
      const { c, run, mock } = setup(batch, mode);
      const result = await run();
      assert.equal(result.status, "failed");
      assert.equal(mock.calls.filter(call => call.ctx.tier === "specialist").length, mode === "first" ? 0 : 1);
      assert.ok(c.getSwarm(result.swarm_id).blackboard.issues.length);
    });
  }
}

it("rebases valid forward dependencies in rework and allocates fresh IDs for repeated work", async () => {
  const { c, run } = setup([{ ...task, depends_on_local: [1] }, task], "rework");
  const result = await run();
  assert.equal(result.status, "delivered");
  const sw = c.getSwarm(result.swarm_id);
  const ids = getAutonomyState(sw)!.lead_task_ids.copy;
  assert.equal(new Set(ids).size, 3);
  assert.deepEqual(sw.tasks[ids[1]!].spec.depends_on, [ids[2]]);
});

it("validates stored graph and identities before continuing a completed team", async () => {
  const { c, run, mock } = setup([task, { ...task, objective: "Edit sidebar" }], "pause");
  const { swarm_id, status } = await run();
  assert.equal(status, "awaiting_human");
  const state = getAutonomyState(c.getSwarm(swarm_id))!;
  const calls = mock.calls.length;
  state.lead_plans.copy[0].depends_on_local = [0];
  await assert.rejects(runAutonomousSwarm(c, { swarm_id }), /cycle/);
  delete state.lead_plans.copy[0].depends_on_local;
  state.lead_task_ids.copy[1] = state.lead_task_ids.copy[0];
  await assert.rejects(runAutonomousSwarm(c, { swarm_id }), /Duplicate/);
  assert.equal(mock.calls.length, calls);
});

it("continuation runs an unmapped mandatory entry even when the team was marked completed", async () => {
  const { c, run } = setup([task], "pause");
  const { swarm_id, status } = await run();
  assert.equal(status, "awaiting_human");
  const sw = c.getSwarm(swarm_id);
  const state = getAutonomyState(sw)!;
  state.lead_plans.copy.push({ ...task, objective: "Omitted work", depends_on_local: [0] });
  state.lead_task_ids.copy.push(null);
  state.lead_dispatched.copy.push(1);
  const result = await runAutonomousSwarm(c, { swarm_id });
  assert.equal(result.status, "delivered");
  assert.equal(sw.tasks[state.lead_task_ids.copy[1]!].status, "accepted");
});
