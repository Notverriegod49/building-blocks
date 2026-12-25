import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CreateMessageRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { MockAdapter } from "../src/adapters/mock.js";
import { createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer, type CreateServerOptions } from "../src/server.js";
import { leanTool, toolSet } from "../src/tool-list.js";

const MODEL = { provider: "mock", model: "local", tags: ["code", "reasoning", "general"], cost_tier: 1 };

async function open({ sampling, ...options }: CreateServerOptions & { sampling?: boolean } = {}) {
  const callers: string[] = [], sampled: string[] = [];
  const { registry, inheritAdapter } = createDefaultAdapterRegistry();
  registry.register(new MockAdapter("mock", async (req, entry, ctx) => {
    callers.push(`${ctx.tier}:${entry.alias}`);
    const part = req.messages.at(-1)!.content[0];
    const json = answer(part.type === "text" ? part.text : "");
    return { text: JSON.stringify(json), json, usage: { input_tokens: 100, output_tokens: 20 } };
  }));
  const answer = (text: string) => {
    const kind = text.match(/# DECISION REQUEST: (\w+)/)?.[1] ?? "WORK";
    return kind === "DECOMPOSE" ? { action: "dispatch_tasks", rationale: "One part", tasks: [{ specialist_role: "engineer", objective: "Fix it", output_spec: "Files", acceptance: ["Works"] }] }
      : kind === "REVIEW" ? { verdict: "accept", feedback: [], rationale: "Good" }
      : kind === "WORK" ? { status: "complete", deliverable: { ok: true }, assumptions: [], needs: [], self_check: { passed: true, notes: "" } }
      : { action: "deliver", summary: "Done", rationale: "Good", gate_results: [{ gate_id: "gate_change_verified", passed: true }] };
  };
  const { server, coordinator } = createBuildingBlocksServer({ adapters: registry, ...options });
  if (sampling) inheritAdapter.setBridge({ supportsSampling: () => true, createMessage: async (params) => {
    const res = await server.server.createMessage(params as never);
    return { ...res, content: res.content as { type: string; text?: string } };
  } });
  const client = new Client({ name: "lean", version: "1" }, sampling ? { capabilities: { sampling: {} } } : {});
  if (sampling) client.setRequestHandler(CreateMessageRequestSchema, (request) => {
    const content = [request.params.messages.at(-1)!.content].flat()[0];
    const text = content.type === "text" ? content.text : "";
    sampled.push(text);
    return { role: "assistant" as const, model: "app", content: { type: "text" as const, text: JSON.stringify(answer(text)) } };
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return {
    client, coordinator, callers, sampled,
    call: async (name: string, args: object) => {
      const result = await client.callTool({ name, arguments: args as Record<string, unknown> });
      const text = (result.content as { text: string }[])[0].text;
      try { return JSON.parse(text); } catch { return { error: text }; }
    },
    close: async () => { await client.close(); await server.close(); },
  };
}

describe("tool list", () => {
  it("stays small, since the host pays for it in every conversation", async () => {
    const all = await open(), some = await open({ tools: "autonomous" });
    try {
      const tokens = async (s: typeof all) => { const { tools } = await s.client.listTools(); return [tools.length, JSON.stringify(tools).length / 4]; };
      const [count, full] = await tokens(all);
      const [few, small] = await tokens(some);
      assert.equal(count, 23);
      assert.ok(full < 8_500, `All tools take ${full} tokens`);
      assert.equal(few, 10);
      assert.ok(small < 4_000, `Autonomous tools take ${small} tokens`);
    } finally { await all.close(); await some.close(); }
  });

  it("drops only what a model can't use", () => {
    const { inputSchema } = leanTool({ name: "t", inputSchema: {
      type: "object", $schema: "x", additionalProperties: false, required: ["maximum"],
      properties: {
        maximum: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "A property that is named like a keyword" },
        $schema: { type: "string" }, propertyNames: { type: "string" },
        scores: { type: "object", propertyNames: { type: "string" }, additionalProperties: { type: "integer", maximum: 5 } },
        list: { type: "array", items: { anyOf: [{ type: "object", properties: {}, additionalProperties: {} }, { type: "null" }] } },
      },
    } } as never);
    assert.deepEqual(inputSchema, {
      type: "object", required: ["maximum"],
      properties: {
        maximum: { type: "integer", minimum: 1, description: "A property that is named like a keyword" },
        $schema: { type: "string" }, propertyNames: { type: "string" },
        scores: { type: "object", additionalProperties: { type: "integer", maximum: 5 } },
        list: { type: "array", items: { anyOf: [{ type: "object", properties: {} }, { type: "null" }] } },
      },
    });
  });

  it("still checks calls against the full schema", async () => {
    const s = await open();
    try {
      const bad = await s.call("swarm_init", { request: "Fix it", execution: { workspace: ".", required_gates: [{ gate_id: "g", criteria: [], check: { type: "nope" } }] } });
      assert.match(bad.error, /check/);
    } finally { await s.close(); }
  });

  it("reads its setting", () => {
    assert.equal(toolSet(undefined), "all");
    assert.equal(toolSet(" Autonomous "), "autonomous");
    assert.throws(() => toolSet("few"), /"all" or "autonomous"/);
  });
});

describe("starting a swarm without naming models", () => {
  const request = "Fix the typo in the login error message";

  it("uses the operator's defaults, and the caller's values over them", async () => {
    const s = await open({ initialModels: { main: { ...MODEL, tags: ["reasoning"] }, cheap: { ...MODEL, tags: ["code"] } } as never, defaults: {
      model_bindings: { tiers: { orchestrator: "main", team_lead: "main", specialist: "cheap" } }, budgets: { token_budget_total: 90_000, cost_ceiling: 5 }, limits: { max_concurrent_specialists: 3 },
    } });
    try {
      const run = await s.call("swarm_run_autonomous", { request, skip_validation_pings: true, budgets: { cost_ceiling: 7 } });
      assert.equal(run.status, "delivered", JSON.stringify(run));
      assert.deepEqual([...new Set(s.callers)].sort(), ["orchestrator:main", "specialist:cheap", "team_lead:main"]);
      const sw = s.coordinator.getSwarm(run.swarm_id);
      assert.deepEqual([sw.config.budgets?.token_budget_total, sw.config.budgets?.cost_ceiling, sw.limits.max_concurrent_specialists], [90_000, 7, 3]);
      const own = await s.call("swarm_init", { request, skip_validation_pings: true, models: { other: MODEL }, model_bindings: { tiers: { specialist: "other" } } });
      assert.equal(s.coordinator.getSwarm(own.swarm_id).config.model_bindings.tiers.specialist, "other");
    } finally { await s.close(); }
  });

  it("explains what is missing", async () => {
    const s = await open();
    try {
      for (const tool of ["swarm_init", "swarm_run_autonomous"]) assert.match((await s.call(tool, { request })).error, /Which model should do the work.*defaults\.model_bindings/);
    } finally { await s.close(); }
  });

  it("lets one model run every tier when the app can't run model calls", async () => {
    const s = await open();
    try {
      const run = await s.call("swarm_run_autonomous", { request, skip_validation_pings: true, specialist_model: MODEL });
      assert.equal(run.status, "delivered", JSON.stringify(run));
      assert.deepEqual([...new Set(s.callers)].sort(), ["orchestrator:specialist_default", "specialist:specialist_default", "team_lead:specialist_default"]);
    } finally { await s.close(); }
  });

  const quiet = { request, skip_validation_pings: true };
  const LOCAL = (tags: string[] = ["general"]) => ({ ...MODEL, tags });
  const disclosed = (run: object) => JSON.stringify(run);

  it("lets defaults with only a specialist run every tier", async () => {
    const s = await open({ initialModels: { main: LOCAL() } as never, defaults: { model_bindings: { tiers: { specialist: "main" } } } });
    try {
      assert.equal((await s.call("swarm_run_autonomous", quiet)).status, "delivered");
      assert.deepEqual([...new Set(s.callers)].sort(), ["orchestrator:main", "specialist:main", "team_lead:main"]);
    } finally { await s.close(); }
  });

  it("keeps the caller's fallbacks for the host, and discloses them", async () => {
    const s = await open();
    try {
      const routed = { ...quiet, models: { safe: LOCAL(), worker: LOCAL() }, fallbacks: { host: ["safe"] }, model_bindings: { tiers: { orchestrator: "host", team_lead: "host", specialist: "worker" } } };
      assert.equal((await s.call("swarm_run_autonomous", routed)).status, "delivered");
      assert.deepEqual([...new Set(s.callers)].sort(), ["orchestrator:safe", "specialist:worker", "team_lead:safe"]);
      const init = await s.call("swarm_init", routed);
      assert.match(disclosed(init.data_disclosure), /tier:team_lead:fallback \[safe\]/);
      const explicit = await s.call("swarm_run_autonomous", { ...routed, fallbacks: undefined });
      assert.notEqual(explicit.status, "delivered", "A tier bound to the host is never moved to another model.");
    } finally { await s.close(); }
  });

  it("stays on the app's own model when nobody chose one, whatever is registered", async () => {
    const s = await open({ initialModels: { coder: LOCAL(["code", "general", "reasoning"]) } as never, sampling: true });
    try {
      const run = await s.call("swarm_run_autonomous", quiet);
      assert.equal(run.status, "delivered", JSON.stringify(run));
      assert.deepEqual([s.callers, s.sampled.length > 3], [[], true]);
      assert.match((await s.call("swarm_init", { ...quiet, models: { host: LOCAL() } })).error, /"host.{0,3} is reserved/);
      // Someone who binds models still gets the profile's hints, and sees where they lead.
      const hinted = await s.call("swarm_init", { ...quiet, models: { plain: LOCAL() }, model_bindings: { tiers: { specialist: "plain" } } });
      assert.match(disclosed(hinted.data_disclosure), /role:engineer:hint \[coder\]/);
    } finally { await s.close(); }
  });

  it("discloses private models, later changes and single tasks", async () => {
    const s = await open();
    const far = { ...LOCAL(), provider: "openai_compatible", base_url: "http://127.0.0.1:9/v1" };
    try {
      const init = await s.call("swarm_init", { ...quiet, models: { plain: LOCAL(), cheap: LOCAL(["code"]), secret: { ...far, tags: ["code", "private"], cost_tier: 3 }, spare: { ...far, base_url: "http://127.0.0.1:8/v1" } },
        fallbacks: { cheap: ["spare"] }, model_bindings: { tiers: { specialist: "plain" }, roles: { fallback: "cheap" } } });
      const text = disclosed(init.data_disclosure);
      assert.match(text, /role:engineer:hint \[cheap\]/);
      assert.match(text, /:9\/v1\)":\["role:engineer:hint \[secret\]"\]/, "A private task would use the private model.");
      assert.match(text, /role:fallback:fallback \[spare\]/);

      const swarm_id = init.swarm_id, entry = { ...far, base_url: "http://127.0.0.1:7/v1" };
      assert.match((await s.call("swarm_register_model", { alias: "host", provider: "openai", model: "m" })).error, /is reserved/);
      await s.call("swarm_register_model", { ...entry, swarm_id, alias: "late", skip_validate: true });
      assert.doesNotMatch(disclosed(s.coordinator.getSwarm(swarm_id).data_disclosure), /late/);
      await s.call("swarm_plan", { swarm_id });
      await s.call("swarm_spawn_team", { swarm_id });
      void s.coordinator.dispatchTask({ swarm_id, team_id: "changes", specialist_role: "engineer", task: { objective: "x", output_spec: "x", acceptance: [], model: "late" }, execute: false });
      assert.match(disclosed(s.coordinator.getSwarm(swarm_id).data_disclosure), /task_override \[late\]/);
      const bound = await s.call("swarm_set_binding", { swarm_id, scope: "tier", target: "team_lead", alias: "late" });
      assert.match(disclosed(bound.data_disclosure), /tier:team_lead \[late\]/);
    } finally { await s.close(); }
  });

  it("puts every setting of the caller above the defaults", async () => {
    const s = await open({ initialModels: { main: LOCAL() } as never, defaults: { model_bindings: { tiers: { specialist: "main" } },
      budgets: { token_budget_total: 300_000, cost_ceiling: 10, conservative: true, worst_case_output_tokens: 2_000, cost_units: { main: { in: 1, out: 2 }, host: { in: 0, out: 0 } } } } });
    try {
      const budgets = async (args: object) => {
        const init = await s.call("swarm_init", { ...quiet, ...args });
        assert.ok(init.swarm_id, JSON.stringify(init));
        return s.coordinator.getSwarm(init.swarm_id).config.budgets as Record<string, any>;
      };
      assert.equal((await budgets({ constraints: { token_budget_total: 1_000 } })).token_budget_total, 1_000);
      assert.equal((await budgets({ limits: { token_budget_total: 2_000 } })).token_budget_total, 2_000);
      const off = await budgets({ budgets: { conservative: false } });
      assert.deepEqual([off.conservative, off.worst_case_output_tokens, off.cost_ceiling], [false, undefined, 10]);
      assert.deepEqual((await budgets({ budgets: { cost_units: { main: { in: 5, out: 5 } } } })).cost_units, { main: { in: 5, out: 5 }, host: { in: 0, out: 0 } });
    } finally { await s.close(); }
  });

  it("refuses a config whose defaults name an unknown model", () => {
    const dir = mkdtempSync(join(tmpdir(), "bb-defaults-"));
    try {
      const file = join(dir, "config.json");
      writeFileSync(file, JSON.stringify({ models: { main: MODEL }, defaults: { model_bindings: { tiers: { specialist: "mian" } } } }));
      const run = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "--config", file], { encoding: "utf8", input: "", timeout: 30_000 });
      assert.equal(run.status, 1);
      assert.match(run.stderr, /names "mian", which isn't in models/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
