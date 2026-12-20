import { it } from "node:test";
import assert from "node:assert/strict";
import { MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { runAutonomousSwarm } from "../src/swarm/autonomy.js";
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

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

function setup() {
  const { registry } = createDefaultAdapterRegistry();
  const started = Array.from({ length: 4 }, barrier);
  const release = Array.from({ length: 4 }, barrier);
  const active = new Set<string>();
  const stats = { count: 0, peak: 0, collisions: 0 };
  registry.register(new MockAdapter("mock", async (req, _entry, ctx) => {
    const content = req.messages.at(-1)!.content[0];
    const text = content.type === "text" ? content.text : "";
    const reply = (json: object) => ({ json, text: JSON.stringify(json), usage: { input_tokens: 1600, output_tokens: 400 } });
    if (ctx.tier === "orchestrator") {
      return reply(text.includes("REQUEST: PLAN") ? { action: "approve_suggested", rationale: "OK" } :
        { action: "deliver", gate_results: evidence, rationale: "Review complete" });
    }
    if (ctx.tier === "team_lead") {
      return reply(text.includes("REQUEST: REVIEW") ? { verdict: "accept", feedback: [], rationale: "OK" } :
        { action: "dispatch_tasks", tasks: [task, { ...task, objective: "Edit sidebar" }], rationale: "Independent sections" });
    }
    const index = stats.count++;
    if (active.has(ctx.agent_id)) stats.collisions++;
    active.add(ctx.agent_id);
    stats.peak = Math.max(stats.peak, active.size);
    started[index]?.resolve();
    await release[index]?.promise;
    active.delete(ctx.agent_id);
    return reply({ status: "complete", deliverable: { result: "edited" }, assumptions: [], needs: [],
      self_check: { passed: true, notes: "checked" } });
  }));
  const { coordinator } = createBuildingBlocksServer({ adapters: registry });
  coordinator.profiles.register(structuredClone(profile));
  return { coordinator, started, release, stats };
}

it("fills spare slots on arrival and each settlement while a straggler holds the first slot", { timeout: 10000 }, async () => {
  const { coordinator: c, started, release, stats } = setup();
  const { swarm_id, suggested_plan } = await c.initSwarm({ ...options, ...init, limits: { max_concurrent_specialists: 2 } });
  c.submitPlan(suggested_plan);
  c.spawnTeam(swarm_id);
  const dispatch = () => c.dispatchTask({ swarm_id, team_id: "copy", specialist_role: "editor", task });
  const first = dispatch();
  await started[0].promise;
  const rest = Array.from({ length: 3 }, dispatch);
  await started[1].promise;
  let drained = false;
  const drain = c.runQueued(swarm_id).then(() => { drained = true; });
  for (let i = 1; i < 4; i++) {
    await started[i].promise;
    assert.equal(stats.count, i + 1);
    release[i].resolve();
  }
  assert.ok((await Promise.all(rest)).every(t => t.status === "awaiting_review"));
  assert.equal(drained, false);
  release[0].resolve();
  await Promise.all([drain, first]);
  assert.deepEqual(stats, { count: 4, peak: 2, collisions: 0 });
  assert.equal((await dispatch()).status, "awaiting_review");
  await c.runQueued(swarm_id);
  assert.equal(stats.count, 5);
});

it("overlaps actual autonomous specialist calls before either reply is released", { timeout: 10000 }, async () => {
  const { coordinator, started, release, stats } = setup();
  const run = runAutonomousSwarm(coordinator, { ...options, init, max_model_calls: 20, max_integration_rounds: 1 });
  await Promise.race([
    started[1].promise,
    run.then(result => assert.fail(`Run ended before both calls started: ${JSON.stringify(result)}`)),
  ]);
  release[0].resolve();
  release[1].resolve();
  assert.equal((await run).status, "delivered");
  assert.deepEqual(stats, { count: 2, peak: 2, collisions: 0 });
});

it("a refused parallel admission waits for the admitted sibling before recording final usage", { timeout: 10000 }, async () => {
  const { coordinator, started, release, stats } = setup();
  const run = runAutonomousSwarm(coordinator, { ...options, init, max_model_calls: 3 });
  await Promise.race([
    started[0].promise,
    run.then(result => assert.fail("Premature result: " + result.status)),
  ]);
  const sw = coordinator.getSwarm(coordinator.listSwarms()[0]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sw.final, undefined);
  release[0].resolve();
  const result = await run;
  assert.equal(result.status, "call_cap_reached");
  assert.equal(stats.count, 1);
  assert.equal(result.final?.usage.total_tokens, 6000);
  assert.equal(result.budget_exposure?.tokens, 0);
  assert.equal(sw.events.at(-1)?.type, "autonomy_completed");
});
