import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AdapterRegistry, InheritAdapter, MockAdapter } from "../src/adapters/index.js";
import { ModelRouter, detectFallbackCycles, normalizeSwarmConfig } from "../src/routing/router.js";
import { redactSecrets, validateApiKeyEnvName, validateBaseUrl, validateSafeIdentifier } from "../src/security.js";
import { resolveSafeCheckpointPath } from "../src/swarm/coordinator.js";
import { MEDIEVAL_KNIGHT_EXAMPLE } from "../src/profiles/examples.js";

function setupRouter(samplingSupported = true) {
  const adapters = new AdapterRegistry();
  const inherit = new InheritAdapter({
    supportsSampling: () => samplingSupported,
    createMessage: async () => ({ role: "assistant", content: { type: "text", text: "{}" }, model: "host" }),
  });
  adapters.register(inherit);
  adapters.register(new MockAdapter("mock"));
  adapters.register(new MockAdapter("mock_vision", undefined, { vision: true }));
  return new ModelRouter(adapters, inherit);
}

describe("ModelRouter & Security", () => {
  it("enforces resolution precedence: task > role > team > tier > global", () => {
    const router = setupRouter(true);
    const config = normalizeSwarmConfig({
      models: {
        global_m: { provider: "mock", model: "g", cost_tier: 1 },
        fast: { provider: "mock", model: "f", cost_tier: 1 },
        team_m: { provider: "mock", model: "t", cost_tier: 2 },
        role_m: { provider: "mock", model: "r", cost_tier: 3 },
        task_m: { provider: "mock", model: "k", cost_tier: 4 },
      },
      model_bindings: {
        tiers: { orchestrator: "host", team_lead: "host", specialist: "fast" },
        teams: { backend: { specialist: "team_m", team_lead: "role_m" } },
        roles: { security_reviewer: "role_m" },
      },
      global_default: "global_m",
      skip_validation_pings: true,
    });

    // Task override wins over role, team, tier
    assert.equal(
      router.resolve(config, { tier: "specialist", team_id: "backend", role_id: "security_reviewer" }, "task_m").selected,
      "task_m"
    );
    // Role wins over team & tier
    assert.equal(
      router.resolve(config, { tier: "specialist", team_id: "backend", role_id: "security_reviewer" }).selected,
      "role_m"
    );
    // Team wins over tier
    assert.equal(
      router.resolve(config, { tier: "specialist", team_id: "backend", role_id: "endpoint_implementer" }).selected,
      "team_m"
    );
    // Tier default when no role/team override
    assert.equal(
      router.resolve(config, { tier: "specialist", team_id: "docs", role_id: "readme_writer" }).selected,
      "fast"
    );
    // Team lead override
    assert.equal(router.resolve(config, { tier: "team_lead", team_id: "backend" }).selected, "role_m");
    // Team lead default -> host
    assert.equal(router.resolve(config, { tier: "team_lead", team_id: "docs" }).selected, "host");
  });

  it("uses profile model_hint in static mode when no explicit role/team binding exists", () => {
    const router = setupRouter(true);
    const config = normalizeSwarmConfig({
      models: {
        fast: { provider: "mock", model: "f", cost_tier: 1, tags: ["general"] },
        coder_expensive: { provider: "mock", model: "ce", cost_tier: 3, tags: ["code"] },
        coder_cheap: { provider: "mock", model: "cc", cost_tier: 1, tags: ["code"] },
      },
      model_bindings: { tiers: { specialist: "fast" } },
      skip_validation_pings: true,
    });

    const res = router.resolve(config, { tier: "specialist", team_id: "backend", role_id: "dev", model_hint: "code" });
    assert.equal(res.selected, "coder_cheap");
  });

  it("enforces privacy tag restriction for private tasks", () => {
    const router = setupRouter(true);
    const config = normalizeSwarmConfig({
      models: {
        cloud: { provider: "mock", model: "c", tags: ["general"] },
        local: { provider: "mock", model: "l", tags: ["private", "cheap"] },
      },
      model_bindings: { tiers: { specialist: "cloud" } },
      fallbacks: { cloud: ["local"] },
      skip_validation_pings: true,
    });

    const res = router.resolve(config, { tier: "specialist" }, undefined, { private_only: true });
    assert.equal(res.selected, "local");

    // Without fallback, throws instead of leaking to cloud
    const strictCfg = normalizeSwarmConfig({
      models: { cloud: { provider: "mock", model: "c", tags: ["general"] } },
      model_bindings: { tiers: { specialist: "cloud" } },
      skip_validation_pings: true,
    });
    assert.throws(() => router.resolve(strictCfg, { tier: "specialist" }, undefined, { private_only: true }));
  });

  it("detects fallback cycles and reports all init checklist errors together", async () => {
    const cycles = detectFallbackCycles({ a: ["b"], b: ["c"], c: ["a"] });
    assert.ok(cycles.length >= 1);

    const router = setupRouter(false);
    const badCfg = normalizeSwarmConfig({
      models: {
        a: { provider: "unknown_provider", model: "x", api_key_env: "sk-1234567890abcdef123456" },
        b: { provider: "mock" }, // missing model
      },
      model_bindings: {
        tiers: { specialist: "missing_alias" },
      },
      fallbacks: { a: ["b"], b: ["a"] },
      privacy: { default_private: true },
      skip_validation_pings: true,
    });

    const { errors } = await router.validateConfig(badCfg);
    assert.ok(errors.length >= 5, `Expected multiple aggregated errors, got: ${errors.join(" | ")}`);
    assert.ok(errors.some((e) => e.includes("environment variable NAME")));
    assert.ok(errors.some((e) => e.includes("unknown provider")));
    assert.ok(errors.some((e) => e.includes("missing_alias")));
    assert.ok(errors.some((e) => e.includes("Fallback loop")));
    assert.ok(errors.some((e) => e.includes('tagged "private"')));
  });

  it("validates assisted mode pool membership and budget ceiling", () => {
    const router = setupRouter(true);
    const config = normalizeSwarmConfig({
      models: {
        fast: { provider: "mock", model: "f", cost_tier: 1 },
        strong: { provider: "mock", model: "s", cost_tier: 4 },
        unapproved: { provider: "mock", model: "u", cost_tier: 1 },
      },
      model_bindings: { tiers: { specialist: "fast" } },
      model_selection: "assisted",
      model_pool: ["fast", "strong"],
      budgets: { cost_ceiling: 0.5 }, // intentionally tiny
      skip_validation_pings: true,
    });

    const plan = structuredClone(MEDIEVAL_KNIGHT_EXAMPLE);
    plan.teams[0].lead_model = "unapproved";
    const check = router.validateAssistedPlan(config, plan);
    assert.ok(check.errors.some((e) => e.includes("not in the approved model_pool")));
    assert.ok(check.errors.some((e) => e.includes("exceeds cost_ceiling")));
  });

  it("redacts raw secrets and rejects raw keys in api_key_env", () => {
    assert.ok(validateApiKeyEnvName("sk-ant-api03-secretvalue12345") !== null);
    assert.equal(validateApiKeyEnvName("ANTHROPIC_API_KEY"), null);

    const leaked = "Authorization: Bearer sk-1234567890abcdef12345 failed";
    const clean = redactSecrets(leaked, ["my-super-secret-value"]);
    assert.ok(!clean.includes("sk-1234567890abcdef12345"));
  });

  it("validates base_url against unsafe schemes, metadata SSRF, and embedded creds", () => {
    assert.equal(validateBaseUrl("http://localhost:11434/v1"), null);
    assert.equal(validateBaseUrl("https://api.openai.com/v1"), null);
    assert.ok(validateBaseUrl("file:///etc/passwd") !== null);
    assert.ok(validateBaseUrl("http://169.254.169.254/latest/meta-data/") !== null);
    assert.ok(validateBaseUrl("http://metadata.google.internal/computeMetadata/v1/") !== null);
    assert.ok(validateBaseUrl("https://user:pass@example.com/v1") !== null);
    assert.ok(validateBaseUrl("not-a-url") !== null);
  });

  it("rejects prototype-pollution identifiers and escaping checkpoint paths", () => {
    assert.ok(validateSafeIdentifier("__proto__", "alias") !== null);
    assert.ok(validateSafeIdentifier("constructor", "team_id") !== null);
    assert.ok(validateSafeIdentifier("prototype", "role_id") !== null);
    assert.equal(validateSafeIdentifier("armor_plates", "team_id"), null);

    assert.ok(resolveSafeCheckpointPath("run1.json").endsWith("run1.json"));
    assert.throws(() => resolveSafeCheckpointPath("../../outside.json"), /must stay inside/);
    assert.throws(() => resolveSafeCheckpointPath("run1.txt"), /must end with \.json/);
  });
});
