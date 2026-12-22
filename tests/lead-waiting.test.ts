import { it } from "node:test";
import assert from "node:assert/strict";
import { MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { runAutonomousSwarm } from "../src/swarm/autonomy.js";
import type { RoleProfile } from "../src/types.js";

const floor = { min_teams: 2, min_specialists: 2 };
const team = (id: string, produces: string[], consumes: string[]): RoleProfile["team_templates"][number] => ({
  team_id: id, name: id, lead_title: "Lead", lead_persona: "Lead.", mandate: "Write", produces, consumes, optional: false, scale_rule: "one",
  specialists: [{ role_id: "writer", title: "Writer", persona: "Write.", skills: [], typical_tasks: [], outputs: [], default_count: 1 }],
});

function setup(circular: boolean, late = false) {
  const leads: { team: string; upstream: string; working: boolean }[] = [];
  const { registry } = createDefaultAdapterRegistry();
  registry.register(new MockAdapter("mock", async (req, _entry, ctx) => {
    const part = req.messages.at(-1)!.content[0];
    const text = part.type === "text" ? part.text : "";
    const out = (json: object) => ({ json, text: JSON.stringify(json), usage: { input_tokens: 10, output_tokens: 10 } });
    if (ctx.tier === "orchestrator") {
      return out(text.includes("REQUEST: PLAN") ? { action: "approve_suggested", rationale: "OK" }
        : { action: "deliver", gate_results: [{ gate_id: "quality", passed: true }], rationale: "OK" });
    }
    if (ctx.tier === "team_lead") {
      if (text.includes("REQUEST: REVIEW")) return out({ verdict: "accept", feedback: [], rationale: "OK" });
      const context = JSON.parse(text.split("# CONTEXT (JSON)\n")[1]);
      const upstream = JSON.stringify(context.upstream_artifacts);
      leads.push({ team: context.team_id, upstream, working: JSON.stringify(context.contracts).includes("upstream_still_working") });
      if (late && context.team_id === "app") {
        if (context.round === 1) return out({ action: "dispatch_tasks", rationale: "Start",
          tasks: [{ specialist_role: "writer", objective: "Early app", acceptance: ["Done"], output_spec: "JSON" }] });
        return out({ action: "request_input", rationale: "Need the name" });
      }
      if ((circular || context.team_id === "app") && !upstream.includes("priceCents")) return out({ action: "request_input", rationale: "Need the name" });
      return out({ action: "dispatch_tasks", rationale: "Go",
        tasks: [{ specialist_role: "writer", objective: "Write " + context.team_id, acceptance: ["Done"], output_spec: "JSON" }] });
    }
    const early = text.includes("Early app");
    await new Promise((resolve) => setTimeout(resolve, early ? 1 : 60));
    if (early) return out({ status: "blocked", deliverable: {}, assumptions: [], needs: ["The name"], self_check: { passed: false, notes: "Blocked" } });
    return out({ status: "complete", deliverable: { field: "priceCents" }, assumptions: [], needs: [], self_check: { passed: true, notes: "OK" } });
  }));
  const { coordinator } = createBuildingBlocksServer({ adapters: registry });
  coordinator.profiles.register({
    profile_id: "waiting", domain: "Code", description: "Waiting", keywords: ["waiting"], orchestrator_title: "Lead", orchestrator_persona: "Lead.",
    team_templates: [team("api", ["names"], circular ? ["usage"] : []), team("app", ["usage"], ["names"])],
    cross_cutting_teams: [], integration_order: ["api", "app"], acceptance_gates: [{ gate_id: "quality", owner: "orchestrator", criteria: ["Done"] }],
    min_staffing: { S: floor, M: floor, L: floor, XL: floor },
  });
  const run = runAutonomousSwarm(coordinator, { request: "Write the waiting code", profile_hint: "waiting", complexity: "M", max_lead_rounds: late ? 1 : 4, init: {
    models: { local: { provider: "mock", model: "local" } }, skip_validation_pings: true,
    model_bindings: { tiers: { orchestrator: "local", team_lead: "local", specialist: "local" } },
  } });
  return { coordinator, leads, run };
}

it("a lead that asks for unfinished upstream work waits for it and then plans with it", async () => {
  const { coordinator, leads, run } = setup(false);
  const result = await run;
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

it("a lead that asks for input in its last round escalates instead of dropping the request", async () => {
  const { leads, run } = setup(false, true);
  const result = await run;
  assert.equal(leads.filter((l) => l.team === "app").length, 2);
  assert.ok(result.escalations.some((e) => e.team_id === "app" && /request_input/.test(e.reason)));
});

it("leads that need each other escalate instead of waiting forever", { timeout: 10_000 }, async () => {
  const { leads, run } = setup(true);
  const result = await run;
  assert.equal(leads.length, 2);
  assert.equal(result.escalations.length, 2);
  assert.equal(result.tasks.total, 0);
});
