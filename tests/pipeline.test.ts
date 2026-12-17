import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AdapterRegistry, MockAdapter } from "../src/adapters/index.js";
import { BudgetTracker, CallPipeline } from "../src/routing/pipeline.js";
import { DEFAULT_LIMITS, ModelRouter, normalizeSwarmConfig } from "../src/routing/router.js";
import { SPECIALIST_ENVELOPE_SCHEMA } from "../src/prompts/assembler.js";
import { SwarmAdapterError } from "../src/types.js";

describe("CallPipeline & Adapter Conformance", () => {
  it("repairs malformed JSON once on the same model and emits output_repaired", async () => {
    let attempt = 0;
    const mock = new MockAdapter("mock", async () => {
      attempt += 1;
      if (attempt === 1) {
        return { text: "Sure! Here is broken json: {status: nope" };
      }
      return {
        text: '```json\n{"status":"complete","deliverable":{"ok":true},"assumptions":[],"needs":[],"self_check":{"passed":true,"notes":"fixed"}}\n```',
      };
    }, { structured_output: "none", tool_calling: false });

    const adapters = new AdapterRegistry();
    adapters.register(mock);
    const router = new ModelRouter(adapters);
    const pipeline = new CallPipeline(adapters, router);
    const config = normalizeSwarmConfig({
      models: { local: { provider: "mock", model: "local-1" } },
      model_bindings: { tiers: { specialist: "local" } },
    });

    const events: string[] = [];
    const res = await pipeline.execute({
      swarm_id: "sw_test",
      config,
      limits: DEFAULT_LIMITS,
      budget: new BudgetTracker(),
      agent: { agent_id: "a1", tier: "specialist" },
      request: {
        system: "Return JSON",
        messages: [{ role: "user", content: [{ type: "text", text: "Do work" }] }],
        response_format: { type: "json", schema: SPECIALIST_ENVELOPE_SCHEMA },
      },
      callbacks: { onEvent: (t) => events.push(t) },
    });

    assert.equal(attempt, 2);
    assert.equal(res.strategy_used, "prompt_only");
    assert.equal(res.produced_by.repaired, true);
    assert.ok(events.includes("output_repaired"));
  });

  it("uses tool_forced strategy when native_schema is unavailable but tool_calling is true", async () => {
    const mock = new MockAdapter("mock", undefined, { structured_output: "none", tool_calling: true });
    const adapters = new AdapterRegistry();
    adapters.register(mock);
    const pipeline = new CallPipeline(adapters, new ModelRouter(adapters));
    const config = normalizeSwarmConfig({
      models: { m: { provider: "mock", model: "m1" } },
      model_bindings: { tiers: { specialist: "m" } },
    });

    const res = await pipeline.execute({
      swarm_id: "sw_test",
      config,
      limits: DEFAULT_LIMITS,
      budget: new BudgetTracker(),
      agent: { agent_id: "a1", tier: "specialist" },
      request: {
        system: "sys",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        response_format: { type: "json", schema: SPECIALIST_ENVELOPE_SCHEMA },
      },
    });

    assert.equal(res.strategy_used, "tool_forced");
    assert.equal((res.parsed_json as { status: string }).status, "complete");
  });

  it("executes actions array convention fallback for models without tool calling", async () => {
    const mock = new MockAdapter(
      "mock",
      async () => ({
        text: JSON.stringify({
          status: "complete",
          deliverable: { done: true },
          assumptions: [],
          needs: [],
          self_check: { passed: true, notes: "" },
          actions: [{ tool: "swarm_message", args: { to: "lead", body: "Hello lead" } }],
        }),
      }),
      { structured_output: "none", tool_calling: false }
    );

    const adapters = new AdapterRegistry();
    adapters.register(mock);
    const pipeline = new CallPipeline(adapters, new ModelRouter(adapters));
    const config = normalizeSwarmConfig({
      models: { m: { provider: "mock", model: "m1" } },
      model_bindings: { tiers: { specialist: "m" } },
    });

    const executed: string[] = [];
    await pipeline.execute({
      swarm_id: "sw_test",
      config,
      limits: DEFAULT_LIMITS,
      budget: new BudgetTracker(),
      agent: { agent_id: "a1", tier: "specialist" },
      request: {
        system: "sys",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        response_format: { type: "json", schema: SPECIALIST_ENVELOPE_SCHEMA },
      },
      callbacks: {
        toolExecutor: async (call) => {
          executed.push(`${call.name}:${JSON.stringify(call.input)}`);
          return { ok: true };
        },
      },
    });

    assert.equal(executed.length, 1);
    assert.ok(executed[0].includes("swarm_message"));
  });

  it("switches immediately on auth_error and records fallback_from + degraded_review", async () => {
    const bad = new MockAdapter("bad", async () => {
      throw new SwarmAdapterError({ code: "auth_error", message: "Bad key", retryable: false });
    });
    const good = new MockAdapter("good");
    const adapters = new AdapterRegistry();
    adapters.register(bad);
    adapters.register(good);
    const pipeline = new CallPipeline(adapters, new ModelRouter(adapters));
    const config = normalizeSwarmConfig({
      models: {
        strong: { provider: "bad", model: "s", cost_tier: 4 },
        cheap: { provider: "good", model: "c", cost_tier: 1 },
      },
      model_bindings: { tiers: { specialist: "strong" } },
      fallbacks: { strong: ["cheap"] },
    });

    const res = await pipeline.execute({
      swarm_id: "sw_test",
      config,
      limits: DEFAULT_LIMITS,
      budget: new BudgetTracker(),
      agent: { agent_id: "rev_1", tier: "specialist", role_id: "security_reviewer" },
      request: {
        system: "sys",
        messages: [{ role: "user", content: [{ type: "text", text: "review" }] }],
      },
    });

    assert.equal(bad.calls.length, 1); // did not retry auth_error
    assert.equal(res.produced_by.alias, "cheap");
    assert.equal(res.produced_by.fallback_from, "strong");
    assert.equal(res.produced_by.degraded_review, true);
  });

  it("triggers 80% warning and freezes optional work at 95% budget", async () => {
    const mock = new MockAdapter("mock", async () => ({
      text: "ok",
      usage: { input_tokens: 500, output_tokens: 460 },
    }));
    const adapters = new AdapterRegistry();
    adapters.register(mock);
    const pipeline = new CallPipeline(adapters, new ModelRouter(adapters));
    const config = normalizeSwarmConfig({
      models: { m: { provider: "mock", model: "m1" } },
      model_bindings: { tiers: { specialist: "m" } },
      budgets: { token_budget_total: 1000, cost_ceiling: 100 },
    });

    const budget = new BudgetTracker();
    const thresholds: number[] = [];
    await pipeline.execute({
      swarm_id: "sw_test",
      config,
      limits: DEFAULT_LIMITS,
      budget,
      agent: { agent_id: "a1", tier: "specialist" },
      request: { system: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] },
      callbacks: { onBudgetThreshold: (lvl) => thresholds.push(lvl) },
    });

    assert.deepEqual(thresholds, [80, 95]);

    await assert.rejects(
      () =>
        pipeline.execute({
          swarm_id: "sw_test",
          config,
          limits: DEFAULT_LIMITS,
          budget,
          optional_work: true,
          agent: { agent_id: "a1", tier: "specialist" },
          request: { system: "s", messages: [{ role: "user", content: [{ type: "text", text: "opt" }] }] },
        }),
      /frozen/
    );
  });

  it("runs parallel calls without cross-talk under per-model concurrency limit", async () => {
    let active = 0;
    let peak = 0;
    const mock = new MockAdapter("mock", async (req) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active -= 1;
      const first = req.messages[0].content[0];
      return { text: first.type === "text" ? `echo:${first.text}` : "" };
    });

    const adapters = new AdapterRegistry();
    adapters.register(mock);
    const pipeline = new CallPipeline(adapters, new ModelRouter(adapters));
    const config = normalizeSwarmConfig({
      models: { m: { provider: "mock", model: "m1", limits: { max_concurrent: 2 } } },
      model_bindings: { tiers: { specialist: "m" } },
    });
    const budget = new BudgetTracker();

    const results = await Promise.all(
      ["A", "B", "C", "D"].map((id) =>
        pipeline.execute({
          swarm_id: "sw_test",
          config,
          limits: DEFAULT_LIMITS,
          budget,
          agent: { agent_id: `a_${id}`, tier: "specialist" },
          request: { system: "s", messages: [{ role: "user", content: [{ type: "text", text: id }] }] },
        })
      )
    );

    assert.equal(peak, 2);
    assert.deepEqual(
      results.map((r) => r.response.text),
      ["echo:A", "echo:B", "echo:C", "echo:D"]
    );
  });
});
