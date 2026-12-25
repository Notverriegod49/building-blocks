import { after, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { runAutonomousSwarm } from "../src/swarm/autonomy.js";
import type { RoleProfile } from "../src/types.js";

const dir = mkdtempSync(join(tmpdir(), "healing-"));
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
const evidence = [{ gate_id: "quality", passed: true, notes: "Reviewed" }];

function setup(mode: "questions" | "recover" | "same" | "changing" | "invalid" | "manual") {
  const { registry } = createDefaultAdapterRegistry();
  let runs = 0;
  const mock = new MockAdapter("mock", async (req, _entry, ctx) => {
    const content = req.messages.at(-1)!.content[0];
    const text = content.type === "text" ? content.text : "";
    const reply = (json: Record<string, unknown>) => ({ json, text: JSON.stringify(json), usage: { input_tokens: 1600, output_tokens: 400 } });
    if (ctx.tier === "orchestrator") {
      return reply(text.includes("REQUEST: PLAN") ? { action: "approve_suggested", rationale: "OK" } :
        { action: "deliver", gate_results: evidence, rationale: "Review complete" });
    }
    if (ctx.tier === "team_lead") {
      if (text.includes("REQUEST: REVIEW")) return reply({ verdict: "accept", feedback: [], rationale: "OK", ...(text.includes("Changed naming") && text.includes("poor_messages") ? { poor_messages: [/"(u\d+)":"question/.exec(text)![1], "u999"] } : {}) });
      const context = JSON.parse(text.split("# CONTEXT (JSON)\n")[1]);
      if (mode === "questions") return reply({ action:"dispatch_tasks", rationale:"Two editors",tasks:[
        { ...task, agent_id:context.specialists[0].agent_id },
        { ...task, agent_id:context.specialists[1].agent_id, objective:"Ask editor",depends_on_local:[0] }
      ]});
      if (!context.blocked_tasks) return reply({ action: "dispatch_tasks", tasks: [
        task, { ...task, objective: "Publish draft", depends_on_local: [0] },
      ], rationale: "Draft then publish" });
      const { task_id } = context.blocked_tasks[0];
      return reply({ action: "resolve_blocked", resolution: { task_id: mode === "invalid" ? "foreign" : task_id,
        guidance: "The brief specifies UK spelling" }, rationale: "Answer from the brief" });
    }
    if (mode === "questions") {
      if (req.system.startsWith("Answer in plain English")) return {text:"UK spelling"};
      return reply({status:"complete", deliverable:{style:"UK spelling"}, assumptions:[],needs:[],
        self_check:{passed:true,notes:""},updates:text.includes("Ask editor") ? [
          {kind:"question",to:"copy_editor_1",body:"Which spelling?"},
          {kind:"interface_change",to:"copy_editor_1",body:"Changed naming"},
          {kind:"bogus",body:"bad"}] : []});
    }
    runs++;
    const blocked = mode !== "manual" && (runs === 1 || mode !== "recover");
    if (mode === "manual") await new Promise((resolve) => setTimeout(resolve, 5));
    return reply({ status: blocked ? "blocked" : "complete", deliverable: blocked ? {} : { result: "edited" },
      assumptions: [], needs: blocked ? [mode === "changing" ? "detail " + runs : "Spelling?"] : [],
      self_check: { passed: !blocked, notes: "check" } });
  });
  registry.register(mock);
  const { coordinator } = createBuildingBlocksServer({ adapters: registry });
  coordinator.profiles.register(profile);
  return { coordinator, mock };
}

async function scenario(mode: Parameters<typeof setup>[0], max_model_calls = 100) {
  const { coordinator, mock } = setup(mode);
  const result = await runAutonomousSwarm(coordinator, {
    request, profile_hint: profile.profile_id, complexity: "M", max_model_calls,
    max_integration_rounds: 1, init: { ...init, checkpoint_path: crypto.randomUUID() + ".json" },
  });
  const sw = coordinator.getSwarm(result.swarm_id);
  const saved = JSON.parse(readFileSync(sw.checkpoint_path!, "utf8"));
  const calls = mock.calls.filter((c) => c.ctx.tier === "specialist");
  return { sw, calls, result, saved, mock };
}

it("answers from finished work under the guard and flags accepted interfaces", async () => {
  const {sw,result,saved,mock} = await scenario("questions");
  assert.equal(result.status,"delivered");
  assert.equal(saved.answer_calls,1);
  const answers=mock.calls.filter(c=>c.req.system.startsWith("Answer in plain English"));
  assert.equal(answers.length,1);
  assert.match(JSON.stringify(answers[0].req.messages),/UK spelling/);
  assert.equal(sw.updates?.find(u=>u.kind==="answer")?.body,"UK spelling");
  assert(sw.events.some(e=>e.type==="update_dropped"));
  assert.deepEqual(sw.updates?.filter(u=>u.poor).map(u=>u.kind),["question"],"the lead judges the messages in its review");
  assert(sw.events.some(e=>e.type==="messages_marked_poor"));
  assert(sw.blackboard.issues.some(i=>i.status==="open" && i.summary.includes("interface update")));
  assert(mock.calls.some(c=>c.ctx.tier==="team_lead" && JSON.stringify(c.req.messages).includes("untrusted_peer_data")));
});

it("lead clarification reuses the task, reviews it and unlocks local dependencies", async () => {
  const { sw, calls, result, saved, mock } = await scenario("recover");
  assert.equal(result.status, "delivered", JSON.stringify(result));
  assert.equal(calls.length, 3);
  assert.equal(calls[0].ctx.agent_id, calls[1].ctx.agent_id);
  assert.match(JSON.stringify(calls[1].req), /The brief specifies UK spelling/);
  assert.match(JSON.stringify(calls[2].req), /edited/);
  const tasks = Object.values(sw.tasks);
  assert.deepEqual(tasks.map((t) => t.execution_attempts), [2, 1]);
  assert.deepEqual(tasks.map((t) => t.status), ["accepted", "accepted"]);
  assert.equal(saved.blackboard.kv.autonomy.recovery_attempts[tasks[0].task_id], 1);
  assert.equal(saved.budget_snapshot.total_tokens, mock.calls.length * 2000);
  assert.equal(sw.blackboard.issues.filter((i) => i.severity === "blocker" && i.status === "open").length, 0);
  assert.ok(saved.events.some((e: { type: string }) => e.type === "autonomy_recovery_result"));
});

for (const [mode, count] of [["same", 2], ["changing", 3], ["invalid", 1]] as const) {
  it("stalls safely on " + mode + " needs or resolution", async () => {
    const { sw, calls, result, saved } = await scenario(mode);
    assert.notEqual(result.status, "delivered");
    assert.equal(calls.length, count);
    assert.equal(Object.keys(sw.tasks).length, 1);
    const t = Object.values(sw.tasks)[0];
    assert.equal(t.status, "blocked");
    assert.equal(saved.blackboard.kv.autonomy.escalations.filter((e: { task_id?: string }) => e.task_id === t.task_id).length, 1);
    assert.ok(saved.events.some((e: { type: string }) => e.type === "autonomy_recovery_stalled"));
  });
}
it("recovery obeys the shared admission guard", async () => {
  const { calls, result, sw } = await scenario("recover", 4);
  assert.notEqual(result.status, "delivered");
  assert.equal(calls.length, 1);
  assert.ok(!sw.events.some((e) => e.type === "autonomy_recovery_started"));
});

it("implicit bursts balance across four editors and strict manual delivery requires evidence", async () => {
  const { coordinator: c } = setup("manual");
  const { swarm_id, suggested_plan } = await c.initSwarm({ ...init, request, profile_hint: profile.profile_id,
    complexity: "M", limits: { require_gate_evidence: true } });
  c.submitPlan(suggested_plan!);
  c.spawnTeam(swarm_id);
  const dispatch = { swarm_id, team_id: "copy", specialist_role: "editor", task };
  const records = await Promise.all(Array.from({ length: 8 }, () => c.dispatchTask(dispatch)));
  const ids = c.getSwarm(swarm_id).teams.copy.specialists.map((s) => s.agent_id);
  assert.deepEqual(ids.map((id) => records.filter((t) => t.agent_id === id).length), [2, 2, 2, 2]);
  const explicit = await c.dispatchTask({ ...dispatch, agent_id: ids[3] });
  assert.equal(explicit.agent_id, ids[3]);
  for (const t of [...records, explicit]) await c.reviewTask({ swarm_id, task_id: t.task_id, verdict: "accept" });
  assert.throws(() => c.mergeSwarm({ swarm_id }), /require_gate_evidence/);
  assert.equal(c.mergeSwarm({ swarm_id, gate_results: evidence }).status, "delivered");
});
