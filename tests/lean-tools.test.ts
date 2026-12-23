import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MockAdapter } from "../src/adapters/mock.js";
import { createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer, type CreateServerOptions } from "../src/server.js";
import { leanTool, toolSet } from "../src/tool-list.js";

const MODEL = { provider: "mock", model: "local", tags: ["code", "reasoning", "general"], cost_tier: 1 };

async function open(options: CreateServerOptions = {}) {
  const callers: string[] = [];
  const { registry } = createDefaultAdapterRegistry();
  registry.register(new MockAdapter("mock", async (req, entry, ctx) => {
    callers.push(`${ctx.tier}:${entry.alias}`);
    const part = req.messages.at(-1)!.content[0];
    const text = part.type === "text" ? part.text : "";
    const kind = ctx.tier === "specialist" ? "WORK" : text.match(/# DECISION REQUEST: (\w+)/)![1];
    const json = kind === "DECOMPOSE" ? { action: "dispatch_tasks", rationale: "One part", tasks: [{ specialist_role: "engineer", objective: "Fix it", output_spec: "Files", acceptance: ["Works"] }] }
      : kind === "REVIEW" ? { verdict: "accept", feedback: [], rationale: "Good" }
      : kind === "WORK" ? { status: "complete", deliverable: { ok: true }, assumptions: [], needs: [], self_check: { passed: true, notes: "" } }
      : { action: "deliver", summary: "Done", rationale: "Good", gate_results: [{ gate_id: "gate_change_verified", passed: true }] };
    return { text: JSON.stringify(json), json, usage: { input_tokens: 100, output_tokens: 20 } };
  }));
  const { server, coordinator } = createBuildingBlocksServer({ adapters: registry, ...options });
  const client = new Client({ name: "lean", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return {
    client, coordinator, callers,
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
      assert.equal(count, 22);
      assert.ok(full < 8_000, `All tools take ${full} tokens`);
      assert.equal(few, 10);
      assert.ok(small < 4_700, `Autonomous tools take ${small} tokens`);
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
