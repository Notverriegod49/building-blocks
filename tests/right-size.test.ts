import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MockAdapter } from "../src/adapters/mock.js";
import { createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { adjustPlan } from "../src/profiles/adjust.js";
import { scalePlanStaffing } from "../src/profiles/staffing.js";
import { DEFAULT_LIMITS } from "../src/routing/router.js";
import { ProfileRegistry } from "../src/profiles/registry.js";
import { createBuildingBlocksServer } from "../src/server.js";
import type { SwarmCoordinator } from "../src/swarm/coordinator.js";
import type { Complexity, RoleProfile, SwarmPlan } from "../src/types.js";

const profiles = new ProfileRegistry();
const suggest = (request: string, id: string, size: Complexity, include?: string[]) =>
  profiles.buildSuggestedPlan("sw_1", profiles.get(id)!, request, size, 12, 8, include);
const people = (plan: SwarmPlan) => plan.teams.flatMap((t) => t.specialists).reduce((n, s) => n + s.count, 0);
const teamIds = (plan: SwarmPlan) => plan.teams.map((t) => t.team_id);

describe("choosing a profile for coding work", () => {
  for (const [request, size] of [
    ["Fix the typo in the login error message", "S"],
    ["Add a --json flag to the export command and test it", "S"],
    ["Add input validation to the signup API endpoint", "S"],
    ["Refactor the parser module", "M"],
    ["Implement dark mode for the settings page", "M"],
    ["Fix the bug affecting all users in one line", "S"],
    ["Fix all lint errors", "L"],
    ["Create a new endpoint for refunds", "S"],
    ["Add a production-grade multi-region authentication service with database replication and failover", "L"],
    ["Migrate 60 React class components to hooks", "L"],
    ["Find performance improvements across this repository", "L"],
  ] as const) {
    it(`treats "${request}" as a change of size ${size}`, () => {
      const got = profiles.classify(request);
      assert.deepEqual([got.profile_id, got.complexity, got.requires_meta_prompt], ["code_change", size, false]);
      assert.ok(got.matched_keywords.length);
    });
  }

  it("keeps new systems and other subjects where they were", () => {
    for (const [request, id] of [
      ["Build a REST API for todos with auth and tests", "software_project"],
      ["Please create a web app that lets people fix and review recipes", "software_project"],
      ["Build a Python parser module from scratch", "software_project"],
      ["Fix a typo in my novel", "creative_writing"],
      ["Improve the marketing campaign for our seo launch", "marketing_campaign"],
      ["Fix the plot of my fantasy novel and its dialogue", "creative_writing"],
      ["Repaint the garden fence and water the tomatoes", "custom"],
    ]) assert.equal(profiles.classify(request).profile_id, id, request);
  });

  it("uses a workspace as a sign of coding work only when nothing else matches", () => {
    assert.equal(profiles.classify("Make it nicer", undefined, "auto", true).profile_id, "code_change");
    assert.equal(profiles.classify("Make it nicer").profile_id, "custom");
    assert.equal(profiles.classify("Build a REST API for todos", undefined, "auto", true).profile_id, "software_project");
    assert.equal(profiles.classify("Refactor the parser module", "software_project").profile_id, "software_project");
    assert.equal(profiles.classify("Fix the typo", undefined, "XL").complexity, "XL");
  });
});

describe("staffing that follows the work", () => {
  it("staffs changes with engineers in one team", () => {
    const sizes = (["S", "M", "L"] as const).map((size) => suggest("Fix it", "code_change", size));
    assert.deepEqual(sizes.map((p) => [p.teams.length, people(p)]), [[1, 1], [1, 3], [1, 8]]);
  });

  it("leaves out departments a small project did not ask for", () => {
    assert.deepEqual(teamIds(suggest("Build a tiny todo service", "software_project", "S")), ["backend", "testing_qa"]);
    assert.deepEqual(teamIds(suggest("Build a todo service", "software_project", "M")), ["architecture", "backend", "testing_qa", "review"]);
    const asked = teamIds(suggest("Build a todo service with a postgres database, docs and metrics", "software_project", "M"));
    for (const id of ["data_infra", "docs_dx", "observability"]) assert.ok(asked.includes(id), id);
    assert.ok(teamIds(suggest("Build a todo service", "software_project", "S", ["docs_dx"])).includes("docs_dx"));
    assert.equal(suggest("Build a todo service", "software_project", "L").teams.length, 7);
  });

  it("never makes a team wait for work that nobody does", () => {
    for (const size of ["S", "M", "L", "XL"] as const) {
      const plan = suggest("Build a todo service", "software_project", size);
      const made = new Set(["brief", ...plan.teams.flatMap((t) => t.produces)]);
      for (const team of plan.teams) assert.deepEqual(team.consumes.filter((a) => !made.has(a)), [], team.team_id);
    }
    const backend = suggest("Build a tiny todo service", "software_project", "S").teams[0];
    assert.match(backend.mandate, /No team supplies api_schema, data_model, architecture_spec/);
  });
});

describe("adjusting a suggested plan", () => {
  const change = suggest("Migrate 60 files", "code_change", "L");
  const project = suggest("Build a todo service", "software_project", "M");

  it("splits one team into areas with their own work", () => {
    const plan = adjustPlan(change, [
      { team_id: "ui", mandate: "Migrate src/ui", owns: ["src/ui"], specialists: 6, after: ["core"] },
      { team_id: "core", mandate: "Migrate src/core", specialists: 2 },
    ]);
    assert.deepEqual(plan.teams.map((t) => [t.team_id, t.owns, people({ ...plan, teams: [t] })]), [["ui", ["src/ui"], 6], ["core", ["Migrate src/core"], 2]]);
    assert.deepEqual(plan.integration_order, ["core", "ui"]);
    assert.deepEqual(plan.contracts.map((c) => [c.from_team, c.to_team, c.artifact]), [["core", "ui", "core_code_change"]]);
    assert.deepEqual(plan.gates, change.gates);
    assert.equal(change.teams[0].team_id, "changes", "The suggestion itself must not change.");
  });

  it("drops teams and points contracts at every copy of a team", () => {
    const plan = adjustPlan(project, [{ team_id: "users_api", like: "backend" }, { team_id: "orders_api", like: "backend" }, { team_id: "testing_qa", specialists: 2 }]);
    assert.deepEqual(plan.contracts.filter((c) => c.to_team === "testing_qa").map((c) => c.from_team).sort(), ["orders_api", "orders_api", "users_api", "users_api"]);
    assert.deepEqual(plan.teams[2].specialists.map((s) => s.count), [1, 1]);
    assert.ok(plan.teams.every((t) => !t.consumes.includes("api_schema")));
  });

  it("keeps every contract when team names differ only in punctuation", () => {
    const plan = adjustPlan(project, [{ team_id: "x-y", like: "backend" }, { team_id: "x_y", like: "backend" }, { team_id: "testing_qa" }]);
    assert.deepEqual([...new Set(plan.contracts.map((c) => c.from_team))].sort(), ["x-y", "x_y"]);
    assert.equal(new Set(plan.contracts.map((c) => c.contract_id)).size, plan.contracts.length);
  });

  it("drops inputs that a smaller staffing target removes", () => {
    const full = suggest("Build a full-stack web app", "software_project", "L");
    const { plan } = scalePlanStaffing(full, { target_teams: 7 }, DEFAULT_LIMITS);
    assert.ok(!plan.teams.some((t) => t.team_id === "frontend" || t.consumes.includes("frontend_code")));
  });

  it("explains choices it can't use", () => {
    const refuses = (choices: Parameters<typeof adjustPlan>[1], message: RegExp, from = change) => assert.throws(() => adjustPlan(from, choices), message);
    refuses([], /at least one team/);
    refuses([{ team_id: "a" }, { team_id: "a" }], /once/);
    refuses([{ team_id: "a" }], /needs like, set to a suggested team: architecture/, project);
    refuses([{ team_id: "a", specialists: 0 }], /at least one specialist/);
    refuses([{ team_id: "a", after: ["a"] }], /can't come after/);
    refuses([{ team_id: "a", after: ["b"] }], /can't come after "b"/);
    refuses([{ team_id: "a", after: ["b"] }, { team_id: "b", after: ["a"] }], /because "b" needs work from "a"/);
    refuses([{ team_id: "backend", after: ["testing_qa"] }, { team_id: "testing_qa" }], /because "testing_qa" needs work from "backend"/, project);
    refuses([{ team_id: "review", like: "backend" }], /"review" is a suggested team, so it can't copy "backend"/, project);
  });
});

const MODELS = {
  models: { local: { provider: "mock", model: "local", tags: ["code", "reasoning", "general"], cost_tier: 1 } },
  model_bindings: { tiers: { orchestrator: "local", team_lead: "local", specialist: "local" } }, skip_validation_pings: true,
};

type Seen = { kind: string; text: string; system: string };
type Use = (call: (name: string, args: object) => Promise<any>, seen: Seen[], coordinator: SwarmCoordinator) => Promise<void>;

async function withServer(planner: () => object, use: Use, verdict: (task: string) => string = () => "accept", override: (kind: string) => object | undefined = () => undefined) {
  const seen: { kind: string; text: string; system: string }[] = [];
  const { registry } = createDefaultAdapterRegistry();
  registry.register(new MockAdapter("mock", async (req, _, ctx) => {
    const part = req.messages.at(-1)!.content[0];
    const text = part.type === "text" ? part.text : "";
    const kind = ctx.tier === "specialist" ? "WORK" : text.match(/# DECISION REQUEST: (\w+)/)![1];
    seen.push({ kind, text, system: req.system ?? "" });
    const context = kind === "WORK" ? {} : JSON.parse(text.split("# CONTEXT (JSON)\n")[1]);
    const json = override(kind) ?? (kind === "PLAN" ? planner()
      : kind === "DECOMPOSE" ? { action: "dispatch_tasks", rationale: "One part", tasks: [{ specialist_role: "engineer", objective: `Change ${context.team_id}`, output_spec: "Files changed", acceptance: ["It works"] }] }
      : kind === "REVIEW" ? { verdict: verdict(text), feedback: ["Try again"], rationale: "Good" }
      : kind === "WORK" ? { status: "complete", deliverable: { changed: ["a.ts"] }, assumptions: [], needs: [], self_check: { passed: true, notes: "" } }
      : { action: "deliver", summary: "Done", rationale: "Good", gate_results: context.gates.map((g: { gate_id: string }) => ({ gate_id: g.gate_id, passed: true })) });
    return { text: JSON.stringify(json), json, usage: { input_tokens: 100, output_tokens: 20 } };
  }));
  const { server, coordinator } = createBuildingBlocksServer({ adapters: registry });
  const client = new Client({ name: "sizes", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    await use(async (name, args) => {
      const result = await client.callTool({ name, arguments: args as Record<string, unknown> });
      const text = (result.content as { text: string }[])[0].text;
      return result.isError ? { error: text } : JSON.parse(text);
    }, seen, coordinator);
  } finally {
    await client.close();
    await server.close();
  }
}

describe("autonomous runs", () => {
  it("make a small change in three calls", () => withServer(() => assert.fail("No planning call is needed"), async (call, seen) => {
    const run = await call("swarm_run_autonomous", { request: "Fix the typo in the login error message", ...MODELS });
    assert.equal(run.status, "delivered", JSON.stringify(run));
    assert.deepEqual(seen.map((s) => s.kind), ["WORK", "REVIEW", "INTEGRATE"]);
    assert.match(seen[0].text, /Do this request in full:\nFix the typo in the login error message/);
    assert.doesNotMatch(seen[0].system, /"self_check"/, "The schema comes with the request, so the prompt doesn't repeat it.");
  }));

  it("ask the lead first when it has something to decide", async () => {
    const small = { request: "Fix the typo in the login error message", ...MODELS };
    const more: object[] = [{ request: `${small.request}. ${"More details. ".repeat(400)}`, complexity: "S" }, { reference_material: ["The style guide"] }, { complexity: "L" }];
    for (const extra of more) await withServer(TWO, async (call, seen) => {
      const run = await call("swarm_run_autonomous", { ...small, ...extra });
      assert.equal(run.status, "delivered", JSON.stringify(run));
      assert.ok(seen.some((s) => s.kind === "DECOMPOSE"), JSON.stringify(extra).slice(0, 80));
    });
  });

  it("plan with the lead when a direct task needs rework", () => withServer(() => assert.fail("No planning call is needed"), async (call, seen) => {
    const run = await call("swarm_run_autonomous", { request: "Fix the typo in the login error message", ...MODELS });
    assert.equal(run.status, "delivered", JSON.stringify(run));
    assert.deepEqual(seen.map((s) => s.kind), ["WORK", "REVIEW", "INTEGRATE", "DECOMPOSE", "WORK", "REVIEW", "INTEGRATE"]);
  }, () => "accept", reworkOnce("changes")));

  it("let the planner split a wide change by area, in a few words", () => withServer(
    () => ({ action: "adjust_suggested", rationale: "Two areas", teams: [{ team_id: "ui", specialists: 4 }, { team_id: "core", after: ["ui"] }] }),
    async (call, seen) => {
      const run = await call("swarm_run_autonomous", { request: "Migrate 60 components to hooks", ...MODELS });
      assert.equal(run.status, "delivered", JSON.stringify(run));
      const count = (kind: string) => seen.filter((s) => s.kind === kind).length;
      assert.deepEqual([count("PLAN"), count("DECOMPOSE"), count("WORK")], [1, 2, 2]);
      assert.match(seen.find((s) => s.kind === "WORK")!.system, /You own one part of the change from start to finish/, "A copied team keeps its people's briefs.");
    }));

  const TWO = () => ({ action: "adjust_suggested", rationale: "In order", teams: [{ team_id: "ui" }, { team_id: "core", after: ["ui"] }] });
  const wide = { request: "Migrate 60 components to hooks", ...MODELS };

  it("start a team only when the teams it comes after are accepted", () => withServer(TWO, async (call, seen) => {
    const run = await call("swarm_run_autonomous", wide);
    assert.equal(run.status, "delivered", JSON.stringify(run));
    assert.deepEqual(seen.map((s) => s.kind), ["PLAN", "DECOMPOSE", "WORK", "REVIEW", "DECOMPOSE", "WORK", "REVIEW", "INTEGRATE"]);
    assert.match(seen[5].text + seen[4].text, /a\.ts/, "The second team sees what the first one delivered.");
  }));

  it("don't start a team when the work it needs was refused", () => withServer(TWO, async (call, seen) => {
    const run = await call("swarm_run_autonomous", { ...wide, limits: { max_review_rounds: 1 }, max_integration_rounds: 1 });
    assert.notEqual(run.status, "delivered");
    assert.ok(!seen.some((s) => s.kind === "WORK" && /Change core/.test(s.text)));
  }, () => "reject"));

  /** The first integration asks for rework of these teams, and the next one delivers. */
  const reworkOnce = (...teams: string[]) => {
    let asked = false;
    return (kind: string) => asked || kind !== "INTEGRATE" ? undefined : (asked = true, { action: "rework", rationale: "Redo", rework: teams.map((team_id) => ({ team_id, instruction: "Redo it" })) });
  };
  const flow = (seen: Seen[]) => seen.flatMap((s) => {
    const team = s.kind === "WORK" ? s.text.match(/Change (\w+)/)?.[1] : s.kind === "DECOMPOSE" ? s.text.match(/"team_id":"(\w+)"/)?.[1] : undefined;
    return team ? [`${s.kind} ${team}`] : [];
  });

  it("redo ordered teams in order", () => withServer(TWO, async (call, seen) => {
    const run = await call("swarm_run_autonomous", wide);
    assert.equal(run.status, "delivered", JSON.stringify(run));
    assert.deepEqual(flow(seen).slice(4), ["DECOMPOSE ui", "WORK ui", "DECOMPOSE core", "WORK core"]);
  }, () => "accept", reworkOnce("core", "ui")));

  it("start a team once rework finishes what it was waiting for", () => {
    let stuck = true;
    const rework = reworkOnce("ui");
    return withServer(TWO, async (call, seen) => {
      const run = await call("swarm_run_autonomous", wide);
      assert.equal(run.status, "delivered", JSON.stringify(run));
      assert.deepEqual(flow(seen).slice(-2), ["DECOMPOSE core", "WORK core"]);
      assert.ok(!run.escalations.some((e: { reason: string }) => /not_started/.test(e.reason)));
    }, () => "accept", (kind) => stuck && kind === "DECOMPOSE" ? (stuck = false, { action: "escalate", rationale: "Which design?" }) : rework(kind));
  });

  it("hand the work over when a complete plan only names the order", () => {
    let coordinatorRef: SwarmCoordinator;
    return withServer(() => {
      const plan = structuredClone(coordinatorRef.suggestedPlan([...(coordinatorRef as any).swarms.values()].at(-1))!);
      const [team] = plan.teams;
      plan.teams.push({ ...structuredClone(team), team_id: "core", like: "changes", produces: ["core_change"], consumes: [], after: ["changes"] });
      plan.integration_order.push("core");
      return { action: "submit_plan", rationale: "Own plan", plan };
    }, async (call, seen, coordinator) => {
      coordinatorRef = coordinator;
      const run = await call("swarm_run_autonomous", wide);
      assert.equal(run.status, "delivered", JSON.stringify(run));
      const lead = seen.find((s) => s.kind === "DECOMPOSE" && /"team_id":"core"/.test(s.text))!;
      assert.match(lead.text, /a\.ts/);
    });
  });

  it("keep a copied team behind the gate of the team it copies", () => withServer(
    () => ({ action: "adjust_suggested", rationale: "Two", teams: [{ team_id: "changes" }, { team_id: "core" }] }),
    async (call, seen, coordinator) => {
      const gated = structuredClone(coordinator.profiles.get("code_change")!) as RoleProfile;
      gated.profile_id = "gated";
      gated.acceptance_gates = [{ gate_id: "gate_owner", owner: "orchestrator", phase: "FINAL_GATE", criteria: ["Approved"], requires_human: true, teams: ["changes"] }];
      coordinator.profiles.registerCustom(gated);
      const run = await call("swarm_run_autonomous", { ...wide, profile_hint: "gated", partial_delivery: true });
      assert.equal(run.status, "awaiting_human", JSON.stringify(run));
      assert.deepEqual(coordinator.getSwarm(run.swarm_id).blackboard.plan!.gates[0].teams, ["changes", "core"]);
    }));

  it("size a change by the places it names", async () => {
    const registry = new ProfileRegistry();
    const size = (request: string) => registry.classify(request, undefined, "auto").complexity;
    assert.equal(size("Migrate the 24 handlers in src/orders and src/users to async functions, and add a test that an error rejects"), "L");
    assert.equal(size("Fix the crash in the order handler"), size("Fix the crash in the order service"));
  });

  it("return an unusable adjustment to the planner with the reason", () => {
    let tries = 0;
    return withServer(() => ({ action: "adjust_suggested", rationale: "Go", teams: tries++ ? [{ team_id: "changes" }] : [] }), async (call, seen) => {
      const run = await call("swarm_run_autonomous", { request: "Refactor the parser module", complexity: "L", ...MODELS });
      assert.equal(run.status, "delivered", JSON.stringify(run));
      assert.match(seen[1].text, /List at least one team/);
    });
  });
});

describe("swarm_plan from the suggestion", () => {
  it("installs the suggestion, or a resized one, without the caller repeating it", () => withServer(() => ({}), async (call) => {
    const start = (request: string) => call("swarm_init", { request, ...MODELS });
    const one = await start("Build a REST API for todos with auth and tests");
    const whole = await call("swarm_plan", { swarm_id: one.swarm_id, strict_staffing: true });
    assert.deepEqual([whole.ok, whole.team_count, "plan" in whole], [true, one.suggested_plan.teams.length, false]);
    assert.equal(one.advice, undefined);

    const two = await start("Migrate 60 components to hooks");
    const resized = await call("swarm_plan", { swarm_id: two.swarm_id, teams: [{ team_id: "ui", specialists: 3 }, { team_id: "core", after: ["ui"] }] });
    assert.deepEqual([resized.team_count, resized.total_specialists, resized.integration_order], [2, 11, ["ui", "core"]]);
    assert.ok(resized.teams[1].consumes.includes("ui_code_change"));

    const small = await start("Fix the typo in the login error message");
    assert.match(small.advice, /single agent/);
    const full = await call("swarm_plan", { plan: small.suggested_plan });
    assert.equal(full.ok, true, "A complete plan still works.");
  }));

  it("gives a copied team exactly the source team's people, and keeps gates fixed at the start", () => withServer(() => ({}), async (call, _, coordinator) => {
    const custom = structuredClone(coordinator.profiles.get("code_change")!) as RoleProfile;
    const [team] = custom.team_templates;
    const reader = { ...structuredClone(team), team_id: "readers", produces: ["notes"], specialists: [{ ...team.specialists[0], persona: "Read only.", tool_allowlist: ["fs_read"] }] };
    Object.assign(custom, { profile_id: "two", team_templates: [{ ...team, specialists: [{ ...team.specialists[0], tool_allowlist: ["fs_read", "fs_write"] }] }, reader],
      acceptance_gates: [{ gate_id: "gate_owner", owner: "orchestrator", phase: "FINAL_GATE", criteria: ["Approved"], requires_human: true }] });
    coordinator.profiles.registerCustom(custom);
    const init = await call("swarm_init", { request: "Refactor the parser module", profile_hint: "two", ...MODELS });
    coordinator.profiles.registerCustom({ ...custom, acceptance_gates: [] });
    const res = await call("swarm_plan", { swarm_id: init.swarm_id, teams: [{ team_id: "changes" }, { team_id: "audit", like: "readers" }] });
    assert.equal(res.ok, true, JSON.stringify(res));
    await call("swarm_spawn_team", { swarm_id: init.swarm_id });
    const sw = coordinator.getSwarm(init.swarm_id);
    assert.deepEqual([sw.teams.audit.specialists[0].persona, sw.teams.audit.specialists[0].tool_allowlist], ["Read only.", ["fs_read"]]);
    assert.equal(sw.blackboard.plan!.gates[0].requires_human, true);

    // A complete plan has to follow the same rules.
    const again = await call("swarm_init", { request: "Refactor the parser module", profile_hint: "two", ...MODELS });
    const plan = coordinator.planFromSuggestion(again.swarm_id, [{ team_id: "changes" }, { team_id: "readers" }]);
    const swapped = structuredClone(plan);
    swapped.teams[1].like = "changes";
    assert.match((await call("swarm_plan", { plan: swapped })).error, /readers.{1,3} is a suggested team, so it can't copy/);
    const renamed = structuredClone(plan);
    renamed.teams[1].team_id = "helpers";
    renamed.integration_order = ["changes", "helpers"];
    assert.equal((await call("swarm_plan", { plan: renamed })).ok, true);
    await call("swarm_spawn_team", { swarm_id: again.swarm_id });
    assert.deepEqual(coordinator.getSwarm(again.swarm_id).teams.helpers.specialists[0].tool_allowlist, ["fs_read"], "A new name doesn't lift a limit.");
  }));

  it("refuses unclear requests", () => withServer(() => ({}), async (call) => {
    const init = await call("swarm_init", { request: "Refactor the parser module", ...MODELS });
    assert.match((await call("swarm_plan", {})).error, /Send swarm_id/);
    assert.match((await call("swarm_plan", { swarm_id: init.swarm_id, plan: init.suggested_plan, teams: [{ team_id: "changes" }] })).error, /either plan/);
    assert.match((await call("swarm_plan", { swarm_id: "sw_none" })).error, /sw_none/);
    const custom = await call("swarm_init", { request: "Repaint the garden fence", ...MODELS });
    assert.match((await call("swarm_plan", { swarm_id: custom.swarm_id })).error, /no suggested plan/);
  }));
});
