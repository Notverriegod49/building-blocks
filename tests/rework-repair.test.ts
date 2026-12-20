import assert from "node:assert/strict";
import { it } from "node:test";
import { AdapterRegistry, MockAdapter } from "../src/adapters/index.js";
import { BudgetTracker, CallPipeline } from "../src/routing/pipeline.js";
import { DEFAULT_LIMITS, ModelRouter, normalizeSwarmConfig } from "../src/routing/router.js";
import { ORCHESTRATOR_INTEGRATION_SCHEMA } from "../src/swarm/autonomy-runtime.js";

const deliver = { action: "deliver", rationale: "Ready", gate_results: [{ gate_id: "quality", passed: true }] };
const rework = { action: "rework", rationale: "Fix" };

function fixture(first: object, next: object, fallback = false) {
  const registry = new AdapterRegistry();
  let calls = 0;
  const mock = new MockAdapter("mock", () => ({
    text: JSON.stringify(calls++ === 0 ? first : next),
    usage: { input_tokens: 100, output_tokens: 25 },
  }));
  registry.register(mock);
  const pipeline = new CallPipeline(registry, new ModelRouter(registry));
  const budget = new BudgetTracker();
  const config = normalizeSwarmConfig({
    models: { a: { provider: "mock", model: "a" }, b: { provider: "mock", model: "b" } },
    model_bindings: { tiers: { orchestrator: "a" } },
    fallbacks: fallback ? { a: ["b"] } : {},
    skip_validation_pings: true,
  });
  const execute = (schema = ORCHESTRATOR_INTEGRATION_SCHEMA) => pipeline.execute({
    swarm_id: "repair", config, budget, limits: DEFAULT_LIMITS,
    agent: { agent_id: "orchestrator", tier: "orchestrator" },
    request: {
      system: "Integrate",
      messages: [{ role: "user", content: [{ type: "text", text: "Review" }] }],
      response_format: { type: "json", schema },
    },
  });
  function checkUsage(count: number) {
    assert.equal(mock.calls.length, count);
    assert.equal(budget.snapshot(config).total_tokens, 125 * count);
    assert.deepEqual(budget.getReserved(), { tokens: 0, cost: 0 });
  }
  return { execute, checkUsage };
}

for (const first of [rework, { ...rework, rework: [] }, { ...rework, rework: [{ team_id: "copy" }] }]) {
  it("rejects delivery after " + JSON.stringify(first), async () => {
    const { execute, checkUsage } = fixture(first, deliver);
    await assert.rejects(execute(), { code: "output_malformed", message: /preserve action/ });
    checkUsage(2);
  });
}

it("keeps rework through fallback and clears it for a fresh decision", async () => {
  const { execute, checkUsage } = fixture(rework, deliver, true);
  await assert.rejects(execute(), { code: "output_malformed" });
  checkUsage(4);
  assert.deepEqual((await execute()).parsed_json, deliver);
  checkUsage(5);
});

it("accepts corrected targets and charges both attempts", async () => {
  const fixed = { ...rework, rework: [{ team_id: "copy", instruction: "Correct section 93" }] };
  const { execute, checkUsage } = fixture(rework, fixed);
  assert.deepEqual((await execute()).parsed_json, fixed);
  checkUsage(2);
});

it("leaves unrelated action schemas free to correct invalid actions", async () => {
  const { execute, checkUsage } = fixture(rework, deliver);
  const result = await execute({ type: "object", properties: { action: { const: "deliver" } } });
  assert.deepEqual(result.parsed_json, deliver);
  checkUsage(2);
});
