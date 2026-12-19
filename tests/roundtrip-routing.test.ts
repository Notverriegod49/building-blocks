/**
 * Preview/execution routing parity end-to-end and structured-output repair
 * token accounting (judge round 2, findings 2 and 3).
 *
 * - Every specialist in a spawned software swarm: the spawn/dispatch preview
 *   alias must equal the alias actually executed and logged, across eligible
 *   profile hints (code/reasoning/general) and the host_model_fallback path.
 * - Native-schema strategy: the schema travels on the wire, a schema-invalid
 *   first response is repaired once on the same model, and BOTH provider round
 *   trips are accounted (the 4,000-token case) in budget and call log.
 *
 * Offline only: MockAdapter + InheritAdapter without sampling, no network.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AdapterRegistry, MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { BudgetTracker, CallPipeline } from "../src/routing/pipeline.js";
import { DEFAULT_LIMITS, ModelRouter, normalizeSwarmConfig } from "../src/routing/router.js";
import { SPECIALIST_ENVELOPE_SCHEMA } from "../src/prompts/assembler.js";
import { createBuildingBlocksServer } from "../src/server.js";
import type { CallLogEntry, ModelEntry, NormalizedRequest, Usage } from "../src/types.js";

const SOFTWARE_BRIEF =
  "Build a full-stack typescript web app with a rest api backend, react frontend and database";

const PARITY_MODELS: Record<string, ModelEntry> = {
  specialist_default: { provider: "mock", model: "mock-fast", tags: ["general"], cost_tier: 1 },
  code_cheap: { provider: "mock", model: "mock-code", tags: ["code"], cost_tier: 1 },
  reason_mid: { provider: "mock", model: "mock-reason", tags: ["reasoning"], cost_tier: 2 },
};

const HINT_EXPECTED: Record<string, string> = {
  code: "code_cheap",
  reasoning: "reason_mid",
  general: "specialist_default",
};

function makeCoordinator() {
  const { registry } = createDefaultAdapterRegistry();
  const mock = new MockAdapter("mock");
  registry.register(mock);
  const { coordinator } = createBuildingBlocksServer({ adapters: registry });
  return { coordinator, mock };
}

describe("Routing round trip: spawn preview equals execution for the whole roster", () => {
  it("every specialist's preview alias matches the executed and logged alias", async () => {
    const { coordinator } = makeCoordinator();
    const init = await coordinator.initSwarm({
      request: SOFTWARE_BRIEF,
      complexity: "M",
      models: PARITY_MODELS,
      model_bindings: {
        tiers: { orchestrator: "specialist_default", team_lead: "specialist_default", specialist: "specialist_default" },
      },
      skip_validation_pings: true,
    });
    coordinator.submitPlan(init.suggested_plan!);
    const spawn = coordinator.spawnTeam(init.swarm_id);
    const sw = coordinator.getSwarm(init.swarm_id);

    // The spawn preview surface the host sees must agree with the agent instances.
    const spawnPreview = new Map<string, string>();
    for (const team of spawn.spawned) {
      for (const s of team.specialists) spawnPreview.set(s.agent_id, s.resolved_alias);
    }

    const seenHints = new Set<string>();
    let executed = 0;
    for (const team of Object.values(sw.teams)) {
      for (const agent of team.specialists) {
        const hint = agent.model_hint ?? "general";
        const expected = HINT_EXPECTED[hint];
        assert.ok(expected, `unexpected model_hint ${hint}`);
        seenHints.add(hint);
        assert.equal(agent.resolved_alias, expected, `preview for ${agent.role_id}`);
        assert.equal(spawnPreview.get(agent.agent_id), expected, `spawn preview for ${agent.role_id}`);

        // Router preview (no requirements) must agree with execution requirements.
        const target = { tier: "specialist" as const, team_id: agent.team_id, role_id: agent.role_id, model_hint: agent.model_hint };
        const preview = coordinator.router.resolve(sw.config, target);
        const withRequirements = coordinator.router.resolve(sw.config, target, undefined, {
          estimated_tokens: 1000,
          max_output_tokens: 2048,
          needs_tools: true,
        });
        assert.equal(preview.selected, expected);
        assert.equal(withRequirements.selected, preview.selected);

        const task = await coordinator.dispatchTask({
          swarm_id: init.swarm_id,
          team_id: agent.team_id,
          agent_id: agent.agent_id,
          specialist_role: agent.role_id,
          task: { objective: `Parity probe for ${agent.role_id}`, output_spec: "JSON artifact", acceptance: ["Probe executed"] },
        });
        assert.equal(task.status, "awaiting_review", `execution failed for ${agent.role_id}: ${JSON.stringify(task.error ?? null)}`);
        assert.equal(task.resolved_alias, expected, `executed alias for ${agent.role_id}`);
        const log = coordinator.getSwarm(init.swarm_id).call_logs.find((l: CallLogEntry) => l.task_id === task.task_id);
        assert.ok(log, `call log for ${agent.role_id}`);
        assert.equal(log!.alias, expected, `logged alias for ${agent.role_id}`);
        assert.equal(log!.provider, "mock");
        executed += 1;
      }
    }
    assert.ok(executed >= 20, `expected the full M software roster, executed ${executed}`);
    assert.deepEqual([...seenHints].sort(), ["code", "general", "reasoning"], "all hint classes must be exercised");
  });

  it("host_model_fallback preview and execution agree when the client lacks sampling", async () => {
    const { coordinator } = makeCoordinator();
    const init = await coordinator.initSwarm({
      request: SOFTWARE_BRIEF,
      complexity: "M",
      models: { specialist_default: PARITY_MODELS.specialist_default },
      model_bindings: { tiers: { orchestrator: "host", team_lead: "host", specialist: "host" } },
      host_model_fallback: "specialist_default",
      skip_validation_pings: true,
    });
    coordinator.submitPlan(init.suggested_plan!);
    coordinator.spawnTeam(init.swarm_id);
    const sw = coordinator.getSwarm(init.swarm_id);
    const designer = sw.teams["architecture"].specialists.find((s) => s.role_id === "system_designer")!;
    assert.equal(designer.resolved_alias, "specialist_default", "preview must resolve through host_model_fallback");
    const resolution = coordinator.router.resolve(sw.config, {
      tier: "specialist",
      team_id: designer.team_id,
      role_id: designer.role_id,
      model_hint: designer.model_hint,
    });
    assert.equal(resolution.selected, "specialist_default");
    assert.match(resolution.reason, /fallback from host/);

    const task = await coordinator.dispatchTask({
      swarm_id: init.swarm_id,
      team_id: "architecture",
      agent_id: designer.agent_id,
      specialist_role: designer.role_id,
      task: { objective: "Design module boundaries", output_spec: "architecture_spec JSON", acceptance: ["Boundaries defined"] },
    });
    assert.equal(task.status, "awaiting_review", `fallback execution failed: ${JSON.stringify(task.error ?? null)}`);
    assert.equal(task.resolved_alias, designer.resolved_alias, "executed alias must match the fallback preview");
    const log = coordinator.getSwarm(init.swarm_id).call_logs.find((l: CallLogEntry) => l.task_id === task.task_id);
    assert.equal(log!.alias, "specialist_default");
  });
});

// ---------------------------------------------------------------------------
// Native-schema repair token accounting through the real pipeline
// ---------------------------------------------------------------------------

const FIXED_USAGE: Usage = { input_tokens: 1600, output_tokens: 400 };

function envelopeText(): string {
  return JSON.stringify({
    status: "complete",
    deliverable: { summary: "native-schema repair probe" },
    assumptions: [],
    needs: [],
    self_check: { passed: true, notes: "ok" },
  });
}

function makePipeEnv(handler: ConstructorParameters<typeof MockAdapter>[1]) {
  const registry = new AdapterRegistry();
  const mock = new MockAdapter("mock", handler);
  registry.register(mock);
  const router = new ModelRouter(registry);
  const pipeline = new CallPipeline(registry, router);
  const config = normalizeSwarmConfig({
    models: { m: { provider: "mock", model: "m1" } },
    model_bindings: { tiers: { specialist: "m" } },
    budgets: { token_budget_total: 10000 },
    skip_validation_pings: true,
  });
  return { pipeline, config, budget: new BudgetTracker(), mock };
}

function exec(env: ReturnType<typeof makePipeEnv>, callbacks: { onEvent?: (t: string, p: Record<string, unknown>) => void; onLog?: (e: CallLogEntry) => void } = {}) {
  return env.pipeline.execute({
    swarm_id: "sw_rt",
    config: env.config,
    limits: { ...DEFAULT_LIMITS, ...(env.config.limits ?? {}) },
    budget: env.budget,
    agent: { agent_id: "a1", tier: "specialist" },
    request: {
      system: "s",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      response_format: { type: "json", schema: SPECIALIST_ENVELOPE_SCHEMA },
    },
    callbacks,
  });
}

describe("Structured-output round trip: native-schema repair accounts both calls (4,000 tokens)", () => {
  it("sends the schema on the wire, repairs once, and reconciles budget + call log", async () => {
    let calls = 0;
    const env = makePipeEnv(async () => {
      calls += 1;
      if (calls === 1) return { text: JSON.stringify({ status: "complete" }), usage: FIXED_USAGE };
      return { text: envelopeText(), usage: FIXED_USAGE };
    });
    const events: string[] = [];
    const logs: CallLogEntry[] = [];
    const res = await exec(env, { onEvent: (t) => events.push(t), onLog: (e) => logs.push(e) });

    assert.equal(calls, 2);
    assert.equal(res.strategy_used, "native_schema");
    assert.equal(res.produced_by.repaired, true);
    for (const call of env.mock.calls) {
      assert.equal(call.req.response_format?.type, "json", "native schema must travel on the wire");
      assert.deepEqual(call.req.response_format?.schema, SPECIALIST_ENVELOPE_SCHEMA);
    }
    const repairMessages = env.mock.calls[1].req.messages;
    const lastUser = [...repairMessages].reverse().find((m) => m.role === "user");
    const repairText = lastUser?.content[0]?.type === "text" ? lastUser.content[0].text : "";
    assert.match(repairText, /Schema validation error/, "repair re-prompt must carry the exact validation error");

    const snap = env.budget.snapshot(env.config);
    assert.equal(snap.total_tokens, 4000, "malformed call + repair must both be accounted");
    assert.equal(snap.by_alias.m.calls, 2);
    assert.equal(logs.length, 1, "one reconciled log entry aggregates both round trips");
    assert.equal(logs[0].usage.input_tokens, 3200);
    assert.equal(logs[0].usage.output_tokens, 800);
    assert.ok(events.includes("output_repaired"));
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("a valid native-schema response needs no repair and accounts one call", async () => {
    const env = makePipeEnv(async () => ({ text: envelopeText(), usage: FIXED_USAGE }));
    const logs: CallLogEntry[] = [];
    const res = await exec(env, { onLog: (e) => logs.push(e) });
    assert.equal(env.mock.calls.length, 1);
    assert.equal(res.strategy_used, "native_schema");
    assert.equal(res.produced_by.repaired, undefined);
    assert.deepEqual(res.parsed_json, JSON.parse(envelopeText()));
    assert.equal(env.budget.snapshot(env.config).total_tokens, 2000);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].usage.input_tokens, 1600);
    assert.equal(logs[0].usage.output_tokens, 400);
  });
});
