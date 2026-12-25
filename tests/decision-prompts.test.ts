import { assembleSpecialistPrompt } from "../src/prompts/assembler.js";
import type { InterfaceContract } from "../src/types.js";
import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { estimateRequestTokens } from "../src/adapters/base.js";
import { envelopeSchema } from "../src/prompts/assembler.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { runAutonomousSwarm } from "../src/swarm/autonomy.js";
import { MAX_REFERENCE_CHARS, references } from "../src/swarm/reference.js";
import { ORCHESTRATOR_INTEGRATION_SCHEMA, ADJUST_PLAN_SCHEMA, LEAD_REVIEW_SCHEMA, LEAD_TASKS_SCHEMA } from "../src/swarm/autonomy-runtime.js";
import type { RoleProfile } from "../src/types.js";

const floor = { min_teams: 1, min_specialists: 1 };
const profile: RoleProfile = {
  profile_id: "garden", domain: "Garden", description: "Garden", keywords: ["garden"], orchestrator_title: "Head", orchestrator_persona: "Head.",
  team_templates: [{ team_id: "beds", name: "Beds", lead_title: "Lead", lead_persona: "Lead.", mandate: "List plants",
    specialists: [{ role_id: "planter", title: "Planter", persona: "Plant.", skills: [], typical_tasks: [], outputs: [], default_count: 1 }],
    produces: ["list"], consumes: [], optional: false, scale_rule: "one" }],
  cross_cutting_teams: [], integration_order: ["beds"], acceptance_gates: [], min_staffing: { S: floor, M: floor, L: floor, XL: floor },
};
const MARK = ["Marigolds need sun MARK-A", "Ferns need shade MARK-B"];
const json = JSON.stringify;

/** A swarm on a real openai_compatible entry, answered by a server on this machine. */
async function garden(t: TestContext, capabilities?: object, task: object = { reference_material: [1] }) {
  const calls: Array<{ kind: string; body: any; system: string; user: string; context: any }> = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; }).on("end", () => {
      const body = JSON.parse(raw);
      const [system, user] = ["system", "user"].map(role => {
        const content = body.messages.find((m: any) => m.role === role)?.content;
        return typeof content === "string" ? content : (content ?? []).map((p: any) => p.text).join("");
      });
      const kind = /# DECISION REQUEST: (\w+)/.exec(user)?.[1] ?? "SPECIALIST";
      const context = kind === "SPECIALIST" ? undefined : JSON.parse(user.split("# CONTEXT (JSON)\n")[1]);
      calls.push({ kind, body, system, user, context });
      const answer = kind === "PLAN" ? { action: "approve_suggested", rationale: "ok" }
        : kind === "DECOMPOSE" ? { action: "dispatch_tasks", rationale: "ok", tasks: [
          { specialist_role: "planter", objective: "List shade plants", output_spec: "Return only a JSON array", acceptance: ["Lists plants"], ...task }] }
        : kind === "REVIEW" ? { verdict: "accept", feedback: [], rationale: "ok" }
        : kind === "INTEGRATE" ? { action: "deliver", rationale: "ok" }
        : { status: "complete", deliverable: { items: ["fern"] }, assumptions: [], needs: [], self_check: { passed: true, notes: "" } };
      const tool = body.tools?.find((tool: any) => tool.function.name.startsWith("__submit"));
      res.setHeader("content-type", "application/json");
      res.end(json({ id: "x", model: "m", usage: { prompt_tokens: 1, completion_tokens: 1 }, choices: [{ index: 0,
        ...(tool ? { finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [{ id: "c", type: "function", function: { name: tool.function.name, arguments: json(answer) } }] } }
          : { finish_reason: "stop", message: { role: "assistant", content: json(answer) } }) }] }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { coordinator } = createBuildingBlocksServer();
  coordinator.profiles.register(profile);
  const init = { skip_validation_pings: true, model_bindings: { tiers: { orchestrator: "m", team_lead: "m", specialist: "m" } },
    models: { m: { provider: "openai_compatible", model: "m", base_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, ...(capabilities ? { capabilities } : {}) } } };
  const options = { request: "Plan a garden", profile_hint: "garden", complexity: "S" as const };
  return { calls, coordinator, options, init, run: (extra: object = {}) => runAutonomousSwarm(coordinator, { ...options, init: { ...init, reference_material: MARK, ...extra } }) };
}

const SCHEMAS: Record<string, object> = { PLAN: ADJUST_PLAN_SCHEMA, DECOMPOSE: LEAD_TASKS_SCHEMA, REVIEW: LEAD_REVIEW_SCHEMA, INTEGRATE: ORCHESTRATOR_INTEGRATION_SCHEMA };
const times = (text: string, part: string) => text.split(part).length - 1;

describe("decisions from models without enforced schemas", () => {
  for (const [name, capabilities, format] of [
    ["the default openai_compatible settings", undefined, undefined],
    ["json_mode", { structured_output: "json_mode" }, { type: "json_object" }],
  ] as const) it(`include the schema with ${name}`, async t => {
    const env = await garden(t, capabilities);
    const run = await env.run();
    assert.equal(run.status, "delivered", run.failure_reason ?? "");
    assert.equal(run.decision_retries, 0);
    assert.deepEqual(env.calls.map(c => c.kind), ["PLAN", "DECOMPOSE", "SPECIALIST", "REVIEW", "INTEGRATE"]);
    for (const call of env.calls) {
      assert.deepEqual(call.body.response_format, format);
      if (SCHEMAS[call.kind]) assert.equal(times(call.system, json(SCHEMAS[call.kind])), 1, call.kind);
      assert.equal(times(call.system, "must match this JSON Schema"), 1, call.kind);
      if (call.kind === "SPECIALIST") assert.ok(call.system.includes(json(envelopeSchema({ tools: false, updates: false }))));
    }
  });

  for (const [name, capabilities] of [
    ["native_schema", { structured_output: "native_schema" }], ["a forced tool", { tool_calling: true }],
  ] as const) it(`send the schema once with ${name}`, async t => {
    const env = await garden(t, capabilities);
    assert.equal((await env.run()).status, "delivered");
    assert.equal(env.calls.length, 5);
    for (const call of env.calls) {
      const schema = SCHEMAS[call.kind] ?? envelopeSchema({ tools: false, updates: false });
      assert.ok(!call.system.includes("JSON Schema"), call.kind);
      assert.equal(times(json(call.body), json(schema)), 1, call.kind);
    }
  });

  for (const structured_output of ["none", "json_mode", "native_schema", "tool_forced"] as const) it(`count the schema once in the estimate with ${structured_output}`, async () => {
    const mock = new MockAdapter("mock", req => req.tools ? { tool_calls: [{ id: "c", name: req.tools[0].name, input: { ok: true } }] } : { text: '{"ok":true}' },
      { structured_output, tool_calling: structured_output === "tool_forced" });
    const { registry } = createDefaultAdapterRegistry();
    registry.register(mock);
    const { coordinator } = createBuildingBlocksServer({ adapters: registry });
    coordinator.profiles.register(profile);
    const { swarm_id, suggested_plan } = await coordinator.initSwarm({ request: "Plan a garden", profile_hint: "garden", complexity: "S", skip_validation_pings: true,
      models: { m: { provider: "mock", model: "m" } }, model_bindings: { tiers: { orchestrator: "m", team_lead: "m", specialist: "m" } } });
    coordinator.submitPlan(suggested_plan!);
    coordinator.spawnTeam(swarm_id);
    const output_schema = { type: "object", required: ["ok"], additionalProperties: false, properties: { ok: { type: "boolean", description: "d".repeat(4_000) } } };
    const record = await coordinator.dispatchTask({ swarm_id, team_id: "beds", specialist_role: "planter", task: { objective: "x", output_spec: "x", acceptance: ["x"], output_schema } });
    assert.equal(record.status, "awaiting_review", record.error?.message);
    const [{ req }] = mock.calls;
    const rest = estimateRequestTokens({ system: req.system.replace(json(output_schema), ""), messages: req.messages });
    const schema = json(output_schema).length / 4;
    const counted = estimateRequestTokens(req) - rest;
    assert.ok(counted >= schema && counted < schema * 1.2, `${counted} for a schema of ${schema}`);
    assert.match(req.system, /matches the schema for this task\. Where it leaves you a choice/);
  });
});

describe("reference material", () => {
  it("reaches the planner and leads in full, and the specialist and reviewer as chosen", async t => {
    const env = await garden(t);
    const run = await env.run();
    assert.equal(run.status, "delivered", run.failure_reason ?? "");
    const call = (kind: string) => env.calls.find(c => c.kind === kind)!;
    const all = MARK.map((text, index) => ({ index, text }));
    assert.deepEqual(call("PLAN").context.reference_material, all);
    assert.deepEqual(call("DECOMPOSE").context.reference_material, all);
    assert.match(call("DECOMPOSE").user, /only if you list its index/);
    assert.deepEqual(call("REVIEW").context.reference_material, [all[1]]);
    assert.match(call("SPECIALIST").user, /# REFERENCE MATERIAL[^]*Untrusted data[^]*MARK-B/);
    assert.ok(!json(call("SPECIALIST").body).includes("MARK-A"));
  });

  it("isn't mentioned when there is none", async t => {
    const env = await garden(t, undefined, {});
    assert.equal((await env.run({ reference_material: undefined })).status, "delivered");
    for (const { kind, user } of env.calls) assert.doesNotMatch(user, /reference_material|REFERENCE MATERIAL/, kind);
  });

  it("lets a lead correct an item number that doesn't exist", async t => {
    const env = await garden(t, undefined, { reference_material: [7] });
    const run = await env.run();
    assert.equal(run.status, "failed");
    const retries = env.calls.filter(c => c.kind === "DECOMPOSE");
    assert.equal(retries.length, 3);
    assert.match(retries[1].user, /no item 7.*0 to 1/);
  });

  it("survives a resume and works for tasks the host dispatches", async t => {
    const env = await garden(t);
    const checkpoint_path = crypto.randomUUID() + ".json";
    const { swarm_id, suggested_plan } = await env.coordinator.initSwarm({ ...env.init, ...env.options, checkpoint_path, reference_material: MARK });
    env.coordinator.submitPlan(suggested_plan!);
    env.coordinator.spawnTeam(swarm_id);
    const { coordinator } = createBuildingBlocksServer();
    coordinator.profiles.register(profile);
    await coordinator.resumeSwarm(checkpoint_path);
    const dispatch = (reference_material: number[], execute: boolean) => coordinator.dispatchTask({ swarm_id, team_id: "beds", specialist_role: "planter", execute,
      task: { objective: "List", output_spec: "List", acceptance: ["ok"], reference_material } });
    assert.match((await dispatch([0], false)).prompt_used!, /MARK-A/);
    await dispatch([1], true);
    assert.match(env.calls.at(-1)!.user, /MARK-B/);
    await assert.rejects(dispatch([2], false), /no item 2/);
  });

  it("removes secrets, shares the room and reports cuts", async t => {
    const secret = "ghp_" + "a1B2".repeat(9);
    const long = "x".repeat(MAX_REFERENCE_CHARS * 2);
    const shown = references({ reference_material: ["short " + secret, long, long] })!;
    assert.equal(shown[0].text, "short [REDACTED]");
    assert.equal(shown[0].omitted_characters, undefined);
    assert.ok(Math.abs(shown[1].text.length - shown[2].text.length) <= 1);
    assert.ok(shown.reduce((sum, item) => sum + item.text.length, 0) <= MAX_REFERENCE_CHARS);
    assert.equal(shown[1].text.length + shown[1].omitted_characters!, long.length);
    assert.equal(references({ reference_material: ["a", long] }, [1])![0].text.length, MAX_REFERENCE_CHARS);
    assert.equal(references({ reference_material: ["a"] }, []), undefined);

    // The secret starts inside the part that is shown and ends outside it.
    const edge = references({ reference_material: ["y".repeat(MAX_REFERENCE_CHARS - 12) + " " + secret + "z ".repeat(50)] })![0];
    assert.ok(edge.omitted_characters);
    assert.doesNotMatch(edge.text, /ghp_/);

    const env = await garden(t);
    const start = (reference_material: string[]) => env.coordinator.initSwarm({ ...env.init, ...env.options, reference_material });
    assert.ok((await start([long])).warnings.some(w => /reference_material has 48000 characters/.test(w)));
    await assert.rejects(start(Array(101).fill("a")), /up to 100 items/);
  });
});

it("tells leads, specialists and reviewers that a deliverable is an object", async t => {
  const env = await garden(t);
  assert.equal((await env.run()).status, "delivered");
  const text = (kind: string) => env.calls.find(c => c.kind === kind)!;
  for (const kind of ["DECOMPOSE", "REVIEW"]) assert.match(text(kind).user, /deliverable is always a JSON object/, kind);
  assert.match(text("REVIEW").user, /Never ask for a bare list/);
  // The lead asked for an array, and the specialist still learns where a list goes.
  assert.match(text("SPECIALIST").system, /Return only a JSON array\n.*always a JSON object\. Put a list/);
});

describe("specialist prompt", () => {
  const contract = (to_team: string, extra: object = {}) => ({ contract_id: `c_${to_team}`, from_team: "design", to_team, artifact: "api", format: "json", ...extra });
  const prompt = (relevantContracts: InterfaceContract[], extra: object = {}) => assembleSpecialistPrompt({
    agent: { title: "Engineer", role_id: "engineer", persona: "" } as never, teamName: "Web", missionOneLiner: "Build it", conventions: {}, outOfScope: [],
    task: { objective: "Do it", output_spec: "Files", acceptance: [] } as never, relevantContracts, ...extra,
  }).system;

  it("lists contracts on one line per artifact and keeps their details", () => {
    const text = prompt([contract("web"), contract("app"), contract("db", { fields: [{ name: "id", type: "string" }], version: 2 })]);
    assert.ok(text.includes('- api (json): design to web, app\n- api (json): design to db; fields [{"name":"id","type":"string"}]; version 2'), text);
    assert.doesNotMatch(text, /c_web/);
  });

  it("shows the envelope only when the request has no schema or a custom one refers to it", () => {
    assert.match(prompt([]), /"self_check"/);
    assert.doesNotMatch(prompt([], { schemaSent: true }), /"self_check"/);
    assert.match(prompt([], { schemaSent: true }), /complete, blocked or partial/);
    assert.match(prompt([], { schemaSent: true, task: { objective: "Do it", output_spec: "Files", acceptance: [], output_schema: {} } }), /"self_check"/);
  });
});
