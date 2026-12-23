import fs from "node:fs";
import path from "node:path";
import { it } from "node:test";
import assert from "node:assert/strict";
import { MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { runAutonomousSwarm, waitsFor } from "../src/swarm/autonomy.js";
import { getAutonomyState } from "../src/swarm/autonomy-runtime.js";
import { checkpointBaseDir } from "../src/swarm/coordinator.js";
import type { RoleProfile } from "../src/types.js";

const floor = { min_teams: 2, min_specialists: 2 };
const team = (id: string, produces: string[], consumes: string[]): RoleProfile["team_templates"][number] => ({
  team_id: id, name: id, lead_title: "Lead", lead_persona: "Lead.", mandate: "Write", produces, consumes, optional: false, scale_rule: "one",
  specialists: [{ role_id: "writer", title: "Writer", persona: "Write.", skills: [], typical_tasks: [], outputs: [], default_count: 1 }],
});

/** With fields, a contract is enough to start on, so the lead is asked at once. */
function setup(circular: boolean, late = 0, onApi = () => {}, fields = true, rework = false) {
  const work: string[] = [];
  let integrations = 0;
  const leads: { team: string; upstream: string; working: boolean; mail: string }[] = [];
  const { registry } = createDefaultAdapterRegistry();
  registry.register(new MockAdapter("mock", async (req, _entry, ctx) => {
    const part = req.messages.at(-1)!.content[0];
    const text = part.type === "text" ? part.text : "";
    const out = (json: object) => ({ json, text: JSON.stringify(json), usage: { input_tokens: 10, output_tokens: 10 } });
    if (ctx.tier === "orchestrator") {
      const plan = text.includes("REQUEST: PLAN") && JSON.parse(text.split("# CONTEXT (JSON)\n")[1]).suggested_plan;
      if (plan && fields) for (const contract of plan.contracts) contract.fields = [{ name: "price", type: "number" }];
      if (!plan && rework && !integrations++) return out({ action: "rework", rework: [{ team_id: "app", instruction: "Round the price" }], rationale: "Fix" });
      return out(plan ? { action: "submit_plan", plan, rationale: "OK" }
        : { action: "deliver", gate_results: [{ gate_id: "quality", passed: true }], rationale: "OK" });
    }
    if (ctx.tier === "team_lead") {
      if (text.includes("REQUEST: REVIEW")) return out({ verdict: "accept", feedback: [], rationale: "OK" });
      const context = JSON.parse(text.split("# CONTEXT (JSON)\n")[1]);
      const upstream = JSON.stringify(context.upstream_artifacts);
      leads.push({ team: context.team_id, upstream, working: JSON.stringify(context.contracts).includes("upstream_still_working"), mail: JSON.stringify(context.mailbox) });
      if (late && context.team_id === "app") {
        if (context.round === 1) return out({ action: "dispatch_tasks", rationale: "Start",
          tasks: [{ specialist_role: "writer", objective: "Early app", acceptance: ["Done"], output_spec: "JSON" }] });
        if (!upstream.includes("priceCents")) return out({ action: "request_input", rationale: "Need the name" });
        return out(context.blocked_tasks.length ? { action: "resolve_blocked", rationale: "Known now", resolution: { task_id: context.blocked_tasks[0].task_id, guidance: "Use priceCents" } }
          : { action: "complete", rationale: "Done" });
      }
      if ((circular || context.team_id === "app") && !upstream.includes("priceCents")) return out({ action: "request_input", rationale: "Need the name" });
      return out({ action: "dispatch_tasks", rationale: "Go", messages: context.team_id === "api" ? [{ to: "app_lead", body: "Rename coming" }] : [],
        tasks: [{ specialist_role: "writer", objective: (context.required_rework ? "Rework " : "Write ") + context.team_id, acceptance: ["Done"], output_spec: "JSON",
          ...(rework && context.team_id === "app" && !context.required_rework ? { depends_on: [context.upstream_artifacts.api[0].task_id] } : {}) }] });
    }
    work.push(text);
    const early = text.includes("Early app");
    await new Promise((resolve) => setTimeout(resolve, early ? 1 : 60));
    if (!early && !text.includes("Write app")) onApi();
    if (early && !text.includes("Use priceCents")) return out({ status: "blocked", deliverable: {}, assumptions: [], needs: ["The name"], self_check: { passed: false, notes: "Blocked" } });
    return out({ status: "complete", deliverable: { field: "priceCents" }, assumptions: [], needs: [], self_check: { passed: true, notes: "OK" } });
  }));
  const { coordinator } = createBuildingBlocksServer({ adapters: registry });
  coordinator.profiles.register({
    profile_id: "waiting", domain: "Code", description: "Waiting", keywords: ["waiting"], orchestrator_title: "Lead", orchestrator_persona: "Lead.",
    team_templates: [team("api", ["names"], circular ? ["usage"] : []), team("app", ["usage"], ["names"])],
    cross_cutting_teams: [], integration_order: ["api", "app"], acceptance_gates: [{ gate_id: "quality", owner: "orchestrator", criteria: ["Done"] }],
    min_staffing: { S: floor, M: floor, L: floor, XL: floor },
  });
  const run = (checkpoint_path?: string) => runAutonomousSwarm(coordinator, { request: "Write the waiting code", profile_hint: "waiting", complexity: "M", max_lead_rounds: late || 4, init: { checkpoint_path,
    models: { local: { provider: "mock", model: "local" } }, skip_validation_pings: true,
    model_bindings: { tiers: { orchestrator: "local", team_lead: "local", specialist: "local" } },
  } });
  return { coordinator, leads, work, run };
}

it("a lead that asks for unfinished upstream work waits for it and then plans with it", async () => {
  const { coordinator, leads, run } = setup(false);
  const result = await run();
  assert.equal(result.status, "delivered", result.failure_reason);
  const app = leads.filter((l) => l.team === "app");
  assert.equal(app.length, 2);
  assert.equal(app[0].working, true);
  assert.match(app[1].upstream, /priceCents/);
  assert.equal(app[1].working, false);
  assert.equal(result.tasks.total, 2);
  assert.equal(coordinator.getSwarm(result.swarm_id).events.filter((e) => e.type === "autonomy_lead_waiting").length, 1);
  assert.deepEqual(result.escalations, []);
});

it("a lead whose only inputs are unfinished isn't asked until they arrive", async () => {
  const { leads, run } = setup(false, 0, undefined, false);
  const result = await run();
  assert.equal(result.status, "delivered", result.failure_reason ?? "");
  const app = leads.filter((l) => l.team === "app");
  assert.deepEqual([app.length, app[0].working], [1, false]);
  assert.match(app[0].upstream, /priceCents/);
  assert.match(app[0].mail, /Rename coming/);

  // Two teams that need each other's work can't both wait.
  const circular = setup(true, 0, undefined, false);
  await circular.run();
  assert.ok(circular.leads.length > 0);
});

it("a lead that asks for input in its last round escalates instead of dropping the request", async () => {
  const { leads, run } = setup(false, 1);
  const result = await run();
  assert.equal(leads.filter((l) => l.team === "app").length, 2);
  assert.ok(result.escalations.some((e) => e.team_id === "app" && /request_input/.test(e.reason)));
});

it("a wait survives a restart, and the lead still has the mail it was answering", async () => {
  const [file, copy] = ["wait.json", "wait-copy.json"].map((n) => crypto.randomUUID() + n);
  const at = (name: string) => path.join(checkpointBaseDir(), name);
  const first = setup(false, 4, () => fs.copyFileSync(at(file), at(copy)));
  assert.equal((await first.run(file)).status, "delivered");
  const app = first.leads.filter((l) => l.team === "app");
  assert.equal(app.length, 3);
  assert.match(app[1].mail, /Rename coming/);
  assert.match(app[2].mail, /Rename coming/);

  const second = setup(false, 4);
  const { swarm_id } = await second.coordinator.resumeSwarm(copy);
  const result = await runAutonomousSwarm(second.coordinator, { swarm_id, retry_interrupted: true });
  assert.equal(result.status, "delivered", result.failure_reason);
  const resumed = second.leads.filter((l) => l.team === "app");
  assert.equal(resumed.length, 1);
  assert.match(resumed[0].upstream, /priceCents/);
  assert.match(resumed[0].mail, /Rename coming/);
});

it("a restored wait that brings nothing escalates once and settles its mail", async () => {
  const [file, copy] = ["quiet.json", "quiet-copy.json"].map((n) => crypto.randomUUID() + n);
  const at = (name: string) => path.join(checkpointBaseDir(), name);
  const first = setup(false, 4, () => fs.copyFileSync(at(file), at(copy)));
  await first.run(file);
  const second = setup(false, 4);
  const sw = await second.coordinator.resumeSwarm(copy);
  const state = getAutonomyState(sw)!;
  // Rework is outstanding, and the upstream team has no accepted work to offer.
  state.rework_requests = [{ team_id: "app", instruction: "Use the name", task_ids: [], round: 1, first_index: 1 }];
  state.rework_rounds = 1;
  sw.blackboard.contracts = {};
  state.lead_waits!.app.seen = "[]";
  const result = await runAutonomousSwarm(second.coordinator, { swarm_id: sw.swarm_id, retry_interrupted: true });
  assert.equal(result.escalations.filter((e) => /request_input/.test(e.reason)).length, 1);
  assert.equal(second.leads.filter((l) => l.team === "app").length, 0);
  assert.deepEqual(getAutonomyState(sw)!.lead_waits, {});
  assert.ok(sw.blackboard.messages.filter((m) => /Rename coming/.test(m.body)).every((m) => m.consumed_by === "app_lead"));
});

it("leads that need each other escalate instead of waiting forever", { timeout: 10_000 }, async () => {
  const { leads, run } = setup(true);
  const result = await run();
  assert.equal(leads.length, 2);
  assert.equal(result.escalations.length, 2);
  assert.equal(result.tasks.total, 0);
});

it("rework gets its inputs even after an earlier batch chose its own", async () => {
  const { work, run } = setup(false, 0, undefined, false, true);
  const result = await run();
  assert.equal(result.status, "delivered", result.failure_reason ?? "");
  const app = work.filter((text) => /(?:Write|Rework) app/.test(text));
  assert.equal(app.length, 2);
  assert.doesNotMatch(app[0], /contract_inputs/, "The chosen result is in the prompt once.");
  assert.match(app[1], /contract_inputs[^]*priceCents/);
});

it("finds waiting teams quickly in a plan with many shared inputs", { timeout: 5_000 }, () => {
  const waiting = new Map(Array.from({ length: 128 }, (_, i) => ["t" + i, [i - 1, i - 2].filter((n) => n >= 0).map((n) => "t" + n)]));
  assert.equal(waitsFor(waiting, "t127", "t0"), true);
  assert.equal(waitsFor(waiting, "t127", "other"), false);
});
