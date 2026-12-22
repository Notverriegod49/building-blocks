import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import assert from "node:assert/strict";
import { MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { runAutonomousSwarm } from "../src/swarm/autonomy.js";
import { getAutonomyState } from "../src/swarm/autonomy-runtime.js";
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


const instruction = "Add a glossary";
const target = { team_id: "copy", instruction };

function setup(response: string, targets = [target], restarted = false, human = false) {
  const { registry } = createDefaultAdapterRegistry();
  const reworkAt = human ? 2 : 1;
  let integrations = restarted ? reworkAt : 0;
  const workers: string[] = [];
  const mock = new MockAdapter("mock", async (req, _, ctx) => {
    const part = req.messages.at(-1)!.content[0];
    const text = part.type === "text" ? part.text : "";
    const out = (json: object) => ({ json, text: JSON.stringify(json), usage: { input_tokens: 100, output_tokens: 100 } });
    if (ctx.tier === "orchestrator") {
      if (text.includes("REQUEST: PLAN")) return out({ action: "approve_suggested", rationale: "OK" });
      if (++integrations === reworkAt || !targets.length) return out({ action: "rework", rework: targets, rationale: "Missing glossary" });
      return out({ action: "deliver", gate_results: human ? [] : evidence, rationale: "OK" });
    }
    if (ctx.tier === "team_lead") {
      if (text.includes("REQUEST: REVIEW")) return out({ verdict: "accept", feedback: [], rationale: "OK" });
      if (!integrations) return out({ action: "dispatch_tasks", tasks: [task, { ...task, objective: "Proofread" }], rationale: "Edit" });
      if (response !== "dispatch" && response !== "optional") return out({ action: response, rationale: "Cannot add glossary" });
      return out({ action: "dispatch_tasks", tasks: [{ ...task, objective: "Glossary", optional: response === "optional" }], rationale: "Fix" });
    }
    workers.push(text);
    return out({ status: "complete", deliverable: { edited: true }, assumptions: [], needs: [],
      self_check: { passed: true, notes: "OK" } });
  });
  registry.register(mock);
  const { coordinator: c } = createBuildingBlocksServer({ adapters: registry });
  c.profiles.register({ ...profile, acceptance_gates: profile.acceptance_gates.map(g => ({ ...g, requires_human: human })) });
  return { c, workers, run: (checkpoint_path?: string) => runAutonomousSwarm(c, { ...options, init: { ...init, checkpoint_path } }) };
}

for (const action of ["complete", "escalate", "request_input"]) {
  it("keeps rework pending after " + action + " and after continuation", async () => {
    const { c, workers, run } = setup(action);
    const result = await run();
    const sw = c.getSwarm(result.swarm_id);
    assert.equal(result.status, "awaiting_human");
    assert.equal(sw.teams.copy.status, "stalled");
    const again = await runAutonomousSwarm(c, { swarm_id: result.swarm_id, strict_gates: false });
    assert.equal(again.status, "awaiting_human");
    assert.deepEqual(getAutonomyState(sw)!.pending_rework, ["copy"]);
    assert.equal(again.integration_rounds, 1);
    assert.equal(workers.length, 2);
  });
}

function checkpointDir(t: import("node:test").TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-rework-"));
  const previous = process.env.BUILDING_BLOCKS_CHECKPOINT_DIR;
  process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.BUILDING_BLOCKS_CHECKPOINT_DIR;
    else process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

it("retries a consumed request on disk restart and accepts fresh mandatory work", async (t) => {
  checkpointDir(t);
  const first = setup("request_input");
  assert.equal((await first.run("resume.json")).status, "awaiting_human");
  const { c, workers } = setup("dispatch", [target], true);
  const sw = await c.resumeSwarm("resume.json");
  const result = await runAutonomousSwarm(c, { swarm_id: sw.swarm_id });
  assert.equal(result.status, "delivered");
  assert.equal(workers.length, 1);
  assert.ok(workers[0].includes(instruction));
  const state = getAutonomyState(sw)!;
  assert.deepEqual(state.pending_rework, []);
  assert.deepEqual(state.rework_requests![0].task_ids, [state.lead_task_ids.copy[2]]);
});

for (const [name, targets] of Object.entries({
  empty: [], unknown: [{ ...target, team_id: "ghost" }], duplicate: [target, target],
  blank: [{ ...target, instruction: " " }], optional: [target],
})) {
  it("rejects " + name + " rework without running additional workers", async () => {
    const { run, workers } = setup(name === "optional" ? name : "dispatch", targets);
    assert.equal((await run()).status, "failed");
    assert.equal(workers.length, 2);
  });
}

it("continues a persisted rework batch missing its task under the reserved ID", async () => {
  const { c, workers, run } = setup("complete");
  const { swarm_id } = await run();
  const sw = c.getSwarm(swarm_id);
  const state = getAutonomyState(sw)!;
  const id = "task_reserved";
  state.lead_plans.copy.push({ ...task, inputs: { required_rework: instruction } });
  state.lead_task_ids.copy.push(id);
  state.rework_requests![0].task_ids.push(id);
  sw.teams.copy.status = "completed";
  const result = await runAutonomousSwarm(c, { swarm_id });
  assert.equal(result.status, "delivered");
  assert.equal(sw.tasks[id].status, "accepted");
  assert.equal(workers.length, 3);
  assert.ok(workers[2].includes(instruction));
});

it("refuses to credit an earlier accepted task to a resumed request", async () => {
  const { c, workers, run } = setup("complete");
  const { swarm_id } = await run();
  const state = getAutonomyState(c.getSwarm(swarm_id))!;
  state.rework_requests![0].task_ids.push(state.lead_task_ids.copy[0]!);
  await assert.rejects(runAutonomousSwarm(c, { swarm_id }), /Invalid rework task mapping/);
  assert.equal(workers.length, 2);
});

it("requires fresh human approval after rework, including across restart", async (t) => {
  checkpointDir(t);
  const first = setup("dispatch", [target], false, true);
  const { swarm_id, status } = await first.run("approval.json");
  assert.equal(status, "awaiting_human");
  assert.equal(first.workers.length, 2);
  const approve = { swarm_id, human_gate_results: evidence, max_integration_rounds: 6 };
  const revised = await runAutonomousSwarm(first.c, approve);
  assert.equal(revised.status, "awaiting_human");
  assert.deepEqual(revised.pending_human_gates.map(g => g.gate_id), ["quality"]);
  assert.equal(first.workers.length, 3);

  const { c, workers } = setup("dispatch", [target], true, true);
  const sw = await c.resumeSwarm("approval.json");
  const state = getAutonomyState(sw)!;
  assert.equal(state.human_gates.quality, undefined);
  // Simulate a legacy checkpoint carrying an approval without a round.
  state.human_gates.quality = { passed: true };
  const resumed = await runAutonomousSwarm(c, { swarm_id, max_integration_rounds: 6 });
  assert.equal(resumed.status, "awaiting_human");
  assert.equal((await runAutonomousSwarm(c, approve)).status, "delivered");
  assert.equal(workers.length, 0);
});

it("preserves a rejection and refuses preapproval while work remains outstanding", async () => {
  const { run, c, workers } = setup("complete", [target], false, true);
  const { swarm_id } = await run();
  const rejected = await runAutonomousSwarm(c, { swarm_id, human_gate_results: [{ gate_id: "quality", passed: false }] });
  assert.equal(rejected.status, "awaiting_human");
  assert.equal(rejected.rework_rounds, 1);
  await assert.rejects(runAutonomousSwarm(c, { swarm_id, human_gate_results: evidence }), /rework is outstanding/);
  assert.equal(getAutonomyState(c.getSwarm(swarm_id))!.human_gates.quality.passed, false);
  assert.equal(workers.length, 2);
});
