/**
 * Regression coverage for the profile model_hint preview/execution divergence.
 *
 * A profile model_hint is a soft preference (MODEL_ROUTING.md §4.3, AGENTS.md
 * invariant 6). When the hinted model cannot run — classically because the hint
 * tag matched the default "host" (inherit) model and the MCP client has no
 * sampling — resolution must fall through to the capable bound specialist tier
 * model instead of failing, and the spawn/dispatch preview must report the same
 * alias that execution uses.
 *
 * Explicit bindings (task override, role, team, assisted assignment), fallback
 * chains, private routing, capability checks and pool constraints stay
 * fail-closed: an ineligible explicit binding never silently falls through to a
 * lower-precedence candidate, and an ineligible model is never selected.
 *
 * Offline only: MockAdapter + InheritAdapter, no network, no live providers.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AdapterRegistry, InheritAdapter, MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { ModelRouter, NoCapableModelError, normalizeSwarmConfig } from "../src/routing/router.js";
import { createBuildingBlocksServer } from "../src/server.js";
import type { SwarmConfig } from "../src/types.js";

const MOCK_ALIAS = "specialist_default";
const SOFTWARE_BRIEF =
  "Build a full-stack typescript web app with a rest api backend, react frontend and database";

function setupRouter(samplingSupported: boolean): ModelRouter {
  const adapters = new AdapterRegistry();
  const inherit = new InheritAdapter({
    supportsSampling: () => samplingSupported,
    createMessage: async () => ({ role: "assistant", content: { type: "text", text: "{}" }, model: "host" }),
  });
  adapters.register(inherit);
  adapters.register(new MockAdapter("mock"));
  return new ModelRouter(adapters, inherit);
}

describe("Routing preview: ineligible profile model_hint falls through to the bound tier model", () => {
  it("host-matched hint with no sampling resolves to the capable bound specialist tier model", () => {
    const router = setupRouter(false);
    const config = normalizeSwarmConfig({
      models: { [MOCK_ALIAS]: { provider: "mock", model: "mock-fast" } },
      model_bindings: { tiers: { orchestrator: MOCK_ALIAS, team_lead: MOCK_ALIAS, specialist: MOCK_ALIAS } },
      skip_validation_pings: true,
    });
    const res = router.resolve(config, {
      tier: "specialist",
      team_id: "architecture",
      role_id: "system_designer",
      model_hint: "reasoning",
    });
    assert.equal(res.selected, MOCK_ALIAS, "ineligible host hint must not block the bound tier model");
    assert.equal(res.primary, MOCK_ALIAS, "tier default becomes primary once the hint is ineligible");
    assert.match(res.reason, /tier default/);
    assert.ok(
      res.skipped.some((s) => s.alias === "host" && /sampling/.test(s.reason)),
      "the unavailable host hint must be recorded as skipped"
    );
  });

  it("an eligible hint still wins over the tier default and reports model_hint", () => {
    const router = setupRouter(true);
    const config = normalizeSwarmConfig({
      models: {
        [MOCK_ALIAS]: { provider: "mock", model: "mock-fast", tags: ["general"] },
        cheap_code: { provider: "mock", model: "mock-cheap", tags: ["code"], cost_tier: 1 },
        pricey_code: { provider: "mock", model: "mock-pricey", tags: ["code"], cost_tier: 3 },
      },
      model_bindings: { tiers: { specialist: MOCK_ALIAS } },
      skip_validation_pings: true,
    });
    const res = router.resolve(config, { tier: "specialist", team_id: "backend", role_id: "dev", model_hint: "code" });
    assert.equal(res.selected, "cheap_code");
    assert.match(res.reason, /model_hint/);
  });

  it("honors the hinted model's own fallback chain before falling through to the tier default", () => {
    const router = setupRouter(false);
    const config = normalizeSwarmConfig({
      models: {
        [MOCK_ALIAS]: { provider: "mock", model: "mock-fast" },
        hint_fb: { provider: "mock", model: "mock-fb" },
      },
      model_bindings: { tiers: { specialist: MOCK_ALIAS } },
      fallbacks: { host: ["hint_fb"] },
      skip_validation_pings: true,
    });
    const res = router.resolve(config, { tier: "specialist", role_id: "dev", model_hint: "reasoning" });
    assert.equal(res.selected, "hint_fb", "the hint's configured fallback must be used before the tier default");
    assert.equal(res.primary, "host");
    assert.match(res.reason, /fallback from host/);
  });

  it("falls through when the hint is ineligible by cost_tier requirement", () => {
    const router = setupRouter(true);
    const config = normalizeSwarmConfig({
      models: {
        [MOCK_ALIAS]: { provider: "mock", model: "mock-fast", cost_tier: 1 },
        pricey_code: { provider: "mock", model: "mock-pricey", tags: ["code"], cost_tier: 5 },
      },
      model_bindings: { tiers: { specialist: MOCK_ALIAS } },
      skip_validation_pings: true,
    });
    const res = router.resolve(
      config,
      { tier: "specialist", role_id: "dev", model_hint: "code" },
      undefined,
      { max_cost_tier: 2 }
    );
    assert.equal(res.selected, MOCK_ALIAS);
    assert.ok(res.skipped.some((s) => s.alias === "pricey_code" && /cost_tier/.test(s.reason)));
  });
});

describe("Routing preview: explicit bindings and policy remain fail-closed", () => {
  it("an ineligible role binding does NOT fall through to the capable tier default", () => {
    const router = setupRouter(false);
    const config = normalizeSwarmConfig({
      models: { [MOCK_ALIAS]: { provider: "mock", model: "mock-fast" } },
      model_bindings: {
        tiers: { specialist: MOCK_ALIAS },
        roles: { system_designer: "host" },
      },
      skip_validation_pings: true,
    });
    assert.throws(
      () => router.resolve(config, { tier: "specialist", team_id: "architecture", role_id: "system_designer" }),
      NoCapableModelError
    );
  });

  it("an ineligible task override does NOT fall through to the capable tier default", () => {
    const router = setupRouter(false);
    const config = normalizeSwarmConfig({
      models: { [MOCK_ALIAS]: { provider: "mock", model: "mock-fast" } },
      model_bindings: { tiers: { specialist: MOCK_ALIAS } },
      skip_validation_pings: true,
    });
    assert.throws(
      () => router.resolve(config, { tier: "specialist", role_id: "dev" }, "host"),
      NoCapableModelError
    );
  });

  it("private routing never leaks to an untagged model when the hint is ineligible", () => {
    const router = setupRouter(true);
    const config = normalizeSwarmConfig({
      models: { [MOCK_ALIAS]: { provider: "mock", model: "mock-fast" } },
      model_bindings: { tiers: { specialist: MOCK_ALIAS } },
      privacy: { default_private: true },
      skip_validation_pings: true,
    });
    // host (reasoning hint) and the untagged tier model both lack the private tag.
    assert.throws(
      () => router.resolve(config, { tier: "specialist", role_id: "dev", model_hint: "reasoning" }),
      NoCapableModelError
    );
  });

  it("private routing falls through to a private-tagged tier model when the hint is ineligible", () => {
    const router = setupRouter(true);
    const config = normalizeSwarmConfig({
      models: { private_tier: { provider: "mock", model: "mock-private", tags: ["private"] } },
      model_bindings: { tiers: { specialist: "private_tier" } },
      privacy: { default_private: true },
      skip_validation_pings: true,
    });
    const res = router.resolve(config, { tier: "specialist", role_id: "dev", model_hint: "reasoning" });
    assert.equal(res.selected, "private_tier");
  });

  it("throws NoCapableModelError when no candidate (hint or tier) can run", () => {
    const router = setupRouter(false);
    const config = normalizeSwarmConfig({
      model_bindings: { tiers: { specialist: "host" } },
      skip_validation_pings: true,
    });
    assert.throws(
      () => router.resolve(config, { tier: "specialist", role_id: "dev", model_hint: "reasoning" }),
      NoCapableModelError
    );
  });
});

describe("Routing preview: coordinator preview agrees with execution for an ineligible host hint", () => {
  function makeCoordinator() {
    const { registry } = createDefaultAdapterRegistry();
    const mock = new MockAdapter("mock");
    registry.register(mock);
    const { coordinator } = createBuildingBlocksServer({ adapters: registry });
    return { coordinator, mock };
  }

  async function initSoftware() {
    const { coordinator, mock } = makeCoordinator();
    const init = await coordinator.initSwarm({
      request: SOFTWARE_BRIEF,
      complexity: "M",
      models: { [MOCK_ALIAS]: { provider: "mock", model: "mock-fast" } },
      model_bindings: { tiers: { orchestrator: MOCK_ALIAS, team_lead: MOCK_ALIAS, specialist: MOCK_ALIAS } },
      skip_validation_pings: true,
    });
    coordinator.submitPlan(init.suggested_plan!);
    coordinator.spawnTeam(init.swarm_id);
    const sw = coordinator.getSwarm(init.swarm_id);
    return { coordinator, mock, init, sw };
  }

  it("spawn preview and dispatch execution both resolve to the bound mock alias", async () => {
    const { coordinator, init, sw } = await initSoftware();
    const designer = sw.teams["architecture"].specialists.find((s) => s.role_id === "system_designer")!;
    assert.equal(designer.model_hint, "reasoning");
    assert.equal(designer.resolved_alias, MOCK_ALIAS, "preview must report the bound mock alias");

    const task = await coordinator.dispatchTask({
      swarm_id: init.swarm_id,
      team_id: "architecture",
      agent_id: designer.agent_id,
      specialist_role: designer.role_id,
      task: { objective: "Design module boundaries", output_spec: "architecture_spec JSON", acceptance: ["Boundaries defined"] },
    });
    assert.equal(
      task.status,
      "awaiting_review",
      `execution must succeed via the bound tier model (status=${task.status}, error=${JSON.stringify(task.error ?? null)})`
    );
    assert.equal(task.resolved_alias, MOCK_ALIAS, "executed alias must match the preview alias");
  });

  it("prompt-only (execute:false) preview resolves to the bound mock alias", async () => {
    const { coordinator, init, sw } = await initSoftware();
    const designer = sw.teams["architecture"].specialists.find((s) => s.role_id === "system_designer")!;
    const task = await coordinator.dispatchTask({
      swarm_id: init.swarm_id,
      team_id: "architecture",
      agent_id: designer.agent_id,
      specialist_role: designer.role_id,
      execute: false,
      task: { objective: "Design module boundaries", output_spec: "architecture_spec JSON", acceptance: ["Boundaries defined"] },
    });
    assert.equal(task.resolved_alias, MOCK_ALIAS);
    assert.ok(task.prompt_used && task.prompt_used.length > 0);
  });

  it("router preview (no requirements) agrees with execution requirements for the host hint", async () => {
    const { coordinator, init, sw } = await initSoftware();
    const config: SwarmConfig = sw.config;
    const designer = sw.teams["architecture"].specialists.find((s) => s.role_id === "system_designer")!;
    const agent = {
      tier: "specialist" as const,
      team_id: designer.team_id,
      role_id: designer.role_id,
      model_hint: designer.model_hint,
    };
    const preview = coordinator.router.resolve(config, agent);
    const executed = coordinator.router.resolve(config, agent, undefined, {
      estimated_tokens: 1000,
      max_output_tokens: 2048,
      needs_tools: true,
    });
    assert.equal(preview.selected, MOCK_ALIAS);
    assert.equal(executed.selected, preview.selected, "preview and execution must agree when the hint is ineligible");
  });
});
