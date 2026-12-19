import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AdapterRegistry, MockAdapter, mapHttpError } from "../src/adapters/index.js";
import { BudgetTracker, CallPipeline, ConcurrencyScheduler } from "../src/routing/pipeline.js";
import { DEFAULT_LIMITS, ModelRouter, normalizeSwarmConfig } from "../src/routing/router.js";
import { SPECIALIST_ENVELOPE_SCHEMA } from "../src/prompts/assembler.js";
import { SwarmAdapterError } from "../src/types.js";
import type { CallContext, Capabilities, ModelEntry, NormalizedRequest, ProviderAdapter, SwarmConfig, Usage } from "../src/types.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function textRequest(text: string): NormalizedRequest {
  return { system: "s", messages: [{ role: "user", content: [{ type: "text", text }] }] };
}

// ~1601 estimated input tokens, matching the reassessment probe's 1600-in/400-out mock.
const BIG_TEXT = "x".repeat(6400);
const PROBE_USAGE: Usage = { input_tokens: 1600, output_tokens: 400 };

function envelopeText(): string {
  return JSON.stringify({
    status: "complete",
    deliverable: { ok: true },
    assumptions: [],
    needs: [],
    self_check: { passed: true, notes: "ok" },
  });
}

interface Env {
  pipeline: CallPipeline;
  config: SwarmConfig;
  budget: BudgetTracker;
  mock: MockAdapter;
}

function makeEnv(opts: {
  handler?: ConstructorParameters<typeof MockAdapter>[1];
  caps?: Partial<Capabilities>;
  budgets?: SwarmConfig["budgets"];
  limits?: Partial<SwarmConfig["limits"]>;
  retry?: SwarmConfig["retry"];
  models?: Record<string, ModelEntry>;
  fallbacks?: Record<string, string[]>;
  privacy?: SwarmConfig["privacy"];
  extraAdapters?: ProviderAdapter[];
} = {}): Env {
  const mock = new MockAdapter("mock", opts.handler, opts.caps);
  const adapters = new AdapterRegistry();
  adapters.register(mock);
  for (const a of opts.extraAdapters ?? []) adapters.register(a);
  const router = new ModelRouter(adapters);
  const pipeline = new CallPipeline(adapters, router);
  const config = normalizeSwarmConfig({
    models: opts.models ?? { m: { provider: "mock", model: "m1" } },
    model_bindings: { tiers: { specialist: Object.keys(opts.models ?? { m: {} })[0] } },
    budgets: opts.budgets,
    limits: opts.limits,
    retry: opts.retry,
    fallbacks: opts.fallbacks,
    privacy: opts.privacy,
    skip_validation_pings: true,
  });
  return { pipeline, config, budget: new BudgetTracker(), mock };
}

function exec(env: Env, overrides: Partial<Parameters<CallPipeline["execute"]>[0]> = {}) {
  return env.pipeline.execute({
    swarm_id: "sw_admission",
    config: env.config,
    limits: { ...DEFAULT_LIMITS, ...(env.config.limits ?? {}) },
    budget: env.budget,
    agent: { agent_id: "a1", tier: "specialist" },
    request: textRequest("hi"),
    ...overrides,
  });
}

function isBudgetExceeded(e: unknown): boolean {
  return e instanceof SwarmAdapterError && e.code === "budget_exceeded";
}

describe("Admission: global per-swarm specialist cap", () => {
  it("bounds 40 parallel specialist dispatches to max_concurrent_specialists (16)", async () => {
    let active = 0;
    let peak = 0;
    const env = makeEnv({
      handler: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await sleep(10);
        active -= 1;
        return { text: "ok", usage: { input_tokens: 100, output_tokens: 50 } };
      },
    });

    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        exec(env, { agent: { agent_id: `sp_${i}`, tier: "specialist" }, task_id: `t_${i}` })
      )
    );

    assert.equal(results.length, 40);
    assert.equal(peak, 16);
    assert.equal(env.budget.snapshot(env.config).total_tokens, 40 * 150);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("honors a custom global cap and keeps swarms independent", async () => {
    const peaks: Record<string, number> = { a: 0, b: 0 };
    const actives: Record<string, number> = { a: 0, b: 0 };
    const env = makeEnv({
      handler: async (_req, _entry, ctx: CallContext) => {
        const key = ctx.swarm_id === "sw_a" ? "a" : "b";
        actives[key] += 1;
        peaks[key] = Math.max(peaks[key], actives[key]);
        await sleep(10);
        actives[key] -= 1;
        return { text: "ok", usage: { input_tokens: 10, output_tokens: 5 } };
      },
      limits: { max_concurrent_specialists: 2 },
    });

    await Promise.all([
      ...Array.from({ length: 8 }, (_, i) =>
        exec(env, { swarm_id: "sw_a", agent: { agent_id: `a_${i}`, tier: "specialist" } })
      ),
      ...Array.from({ length: 4 }, (_, i) =>
        exec(env, { swarm_id: "sw_b", agent: { agent_id: `b_${i}`, tier: "specialist" } })
      ),
    ]);

    assert.equal(peaks.a, 2);
    assert.equal(peaks.b, 2);
  });

  it("serializes concurrent calls sharing one agent identity", async () => {
    let active = 0;
    let peak = 0;
    const env = makeEnv({
      handler: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await sleep(5);
        active -= 1;
        return { text: "ok", usage: { input_tokens: 10, output_tokens: 5 } };
      },
    });

    await Promise.all(
      Array.from({ length: 8 }, (_, i) => exec(env, { task_id: `t_${i}` }))
    );

    assert.equal(peak, 1);
    assert.equal(env.budget.snapshot(env.config).by_alias.m.calls, 8);
  });
});

describe("Admission: race-free scheduler capacity", () => {
  it("never exceeds the model cap under 40-way burst churn", async () => {
    let active = 0;
    let peak = 0;
    const env = makeEnv({
      handler: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await sleep(1);
        active -= 1;
        return { text: "ok", usage: { input_tokens: 10, output_tokens: 5 } };
      },
      models: { m: { provider: "mock", model: "m1", limits: { max_concurrent: 3 } } },
    });

    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) => exec(env, { agent: { agent_id: `sp_${i}`, tier: "specialist" } }))
    );
    assert.equal(results.length, 40);
    assert.ok(peak <= 3, `peak ${peak} exceeded model cap 3`);
    assert.equal(peak, 3);
  });

  it("scheduler hands slots directly and supports abort while queued", async () => {
    const scheduler = new ConcurrencyScheduler();
    let active = 0;
    let peak = 0;
    const job = () =>
      scheduler.runWithLocks([{ key: "k", max: 2 }], async () => {
        active += 1;
        peak = Math.max(peak, active);
        await sleep(5);
        active -= 1;
      });
    await Promise.all(Array.from({ length: 10 }, job));
    assert.equal(peak, 2);

    const controller = new AbortController();
    const slow = scheduler.runWithLocks([{ key: "q", max: 1 }], () => sleep(60));
    const queued = scheduler.runWithLocks([{ key: "q", max: 1 }], async () => "ran", { abort: controller.signal });
    setTimeout(() => controller.abort(), 10);
    await assert.rejects(() => queued, /abort/i);
    await slow;
    // Slot must not leak after the queued waiter was cancelled.
    const after = await scheduler.runWithLocks([{ key: "q", max: 1 }], async () => "ok");
    assert.equal(after, "ok");
  });
});

describe("Admission: atomic budget reservation and reconciliation", () => {
  it("sequential probe: 30 tasks against a 10,000-token budget spend exactly 10,000", async () => {
    const env = makeEnv({
      handler: async () => ({ text: "ok", usage: PROBE_USAGE }),
      budgets: { token_budget_total: 10000 },
    });

    let ok = 0;
    let rejected = 0;
    for (let i = 0; i < 30; i++) {
      try {
        await exec(env, { request: textRequest(BIG_TEXT), task_id: `t_${i}` });
        ok += 1;
      } catch (e) {
        assert.ok(isBudgetExceeded(e), `expected budget_exceeded, got: ${e}`);
        rejected += 1;
      }
    }

    const snap = env.budget.snapshot(env.config);
    assert.equal(ok, 5);
    assert.equal(rejected, 25);
    assert.equal(snap.total_tokens, 10000);
    assert.equal(snap.by_alias.m.calls, 5);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("concurrent probe: 30 parallel tasks never oversubscribe a 10,000-token budget", async () => {
    const env = makeEnv({
      handler: async () => {
        await sleep(5);
        return { text: "ok", usage: PROBE_USAGE };
      },
      budgets: { token_budget_total: 10000 },
    });

    const settled = await Promise.allSettled(
      Array.from({ length: 30 }, (_, i) =>
        exec(env, { request: textRequest(BIG_TEXT), agent: { agent_id: `sp_${i}`, tier: "specialist" }, task_id: `t_${i}` })
      )
    );

    const ok = settled.filter((s) => s.status === "fulfilled").length;
    const failures = settled.filter((s) => s.status === "rejected");
    assert.ok(ok >= 2, `expected several admitted calls, got ${ok}`);
    assert.equal(failures.length, 30 - ok);
    for (const f of failures) {
      assert.ok(isBudgetExceeded((f as PromiseRejectedResult).reason), `expected budget_exceeded, got: ${(f as PromiseRejectedResult).reason}`);
    }
    const snap = env.budget.snapshot(env.config);
    assert.ok(snap.total_tokens <= 10000, `overspent: ${snap.total_tokens}`);
    assert.equal(snap.total_tokens, ok * 2000);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("provider cap of one serializes the burst and still respects the budget", async () => {
    let active = 0;
    let peak = 0;
    const env = makeEnv({
      handler: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await sleep(5);
        active -= 1;
        return { text: "ok", usage: PROBE_USAGE };
      },
      budgets: { token_budget_total: 10000, per_provider: { mock: { max_concurrent: 1 } } },
    });

    const settled = await Promise.allSettled(
      Array.from({ length: 30 }, (_, i) =>
        exec(env, { request: textRequest(BIG_TEXT), agent: { agent_id: `sp_${i}`, tier: "specialist" } })
      )
    );

    const ok = settled.filter((s) => s.status === "fulfilled").length;
    assert.equal(peak, 1);
    assert.equal(ok, 5);
    assert.equal(env.budget.snapshot(env.config).total_tokens, 10000);
    for (const f of settled.filter((s) => s.status === "rejected")) {
      assert.ok(isBudgetExceeded((f as PromiseRejectedResult).reason));
    }
  });

  it("cost ceiling reservations bound spend under sequential load", async () => {
    const env = makeEnv({
      handler: async () => ({ text: "ok", usage: PROBE_USAGE }),
      budgets: { cost_ceiling: 5, cost_units: { m: { in: 1, out: 2 } } },
    });

    let ok = 0;
    for (let i = 0; i < 3; i++) {
      try {
        await exec(env, { request: textRequest(BIG_TEXT) });
        ok += 1;
      } catch (e) {
        assert.ok(isBudgetExceeded(e));
      }
    }
    const snap = env.budget.snapshot(env.config);
    assert.equal(ok, 2);
    assert.ok(snap.total_cost <= 5, `cost overspend: ${snap.total_cost}`);
    assert.equal(snap.total_cost, 4.8);
  });

  it("records usage of BOTH the malformed call and its repair (4,000 tokens)", async () => {
    let calls = 0;
    const env = makeEnv({
      caps: { structured_output: "none", tool_calling: false },
      handler: async () => {
        calls += 1;
        if (calls === 1) return { text: "broken {", usage: PROBE_USAGE };
        return { text: envelopeText(), usage: PROBE_USAGE };
      },
    });

    const logs: Array<{ usage: Usage; cost_units: number }> = [];
    const res = await exec(env, {
      request: { ...textRequest("hi"), response_format: { type: "json", schema: SPECIALIST_ENVELOPE_SCHEMA } },
      callbacks: { onLog: (e) => logs.push({ usage: e.usage, cost_units: e.cost_units }) },
    });

    assert.equal(calls, 2);
    assert.equal(res.produced_by.repaired, true);
    const snap = env.budget.snapshot(env.config);
    assert.equal(snap.total_tokens, 4000);
    assert.equal(snap.by_alias.m.calls, 2);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].usage.input_tokens, 3200);
    assert.equal(logs[0].usage.output_tokens, 800);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("reconciles retries: failed attempt releases its reservation, success records actual usage", async () => {
    let calls = 0;
    const env = makeEnv({
      handler: async () => {
        calls += 1;
        if (calls === 1) throw new SwarmAdapterError({ code: "timeout", message: "timed out", retryable: true });
        return { text: "ok", usage: PROBE_USAGE };
      },
      retry: { max_attempts_per_model: 2, backoff_ms: [1, 1] },
      budgets: { token_budget_total: 10000 },
    });

    await exec(env, { request: textRequest(BIG_TEXT) });
    const snap = env.budget.snapshot(env.config);
    assert.equal(calls, 2);
    assert.equal(snap.total_tokens, 2000);
    assert.equal(snap.by_alias.m.calls, 2);
    assert.equal(snap.by_alias.m.errors, 1);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("records usage across tool-loop iterations", async () => {
    let calls = 0;
    const executed: string[] = [];
    const env = makeEnv({
      caps: { structured_output: "none", tool_calling: true },
      handler: async () => {
        calls += 1;
        if (calls === 1) {
          return { text: "", tool_calls: [{ id: "t1", name: "lookup", input: { q: "x" } }], stop_reason: "tool_use", usage: { input_tokens: 1000, output_tokens: 200 } };
        }
        return { text: "done", usage: { input_tokens: 1100, output_tokens: 300 } };
      },
    });

    await exec(env, {
      request: {
        ...textRequest("hi"),
        tools: [{ name: "lookup", description: "lookup", input_schema: { type: "object" } }],
      },
      callbacks: {
        toolExecutor: async (call) => {
          executed.push(call.name);
          return { answer: 42 };
        },
      },
    });

    assert.deepEqual(executed, ["lookup"]);
    const snap = env.budget.snapshot(env.config);
    assert.equal(snap.total_tokens, 2600);
    assert.equal(snap.by_alias.m.calls, 2);
  });

  it("reconciles fallback: error on primary, actual usage on fallback alias", async () => {
    const bad = new MockAdapter("bad", async () => {
      throw new SwarmAdapterError({ code: "auth_error", message: "bad key", retryable: false });
    });
    const env = makeEnv({
      models: {
        strong: { provider: "bad", model: "s", cost_tier: 4 },
        cheap: { provider: "mock", model: "c", cost_tier: 1 },
      },
      fallbacks: { strong: ["cheap"] },
      handler: async () => ({ text: "ok", usage: PROBE_USAGE }),
      extraAdapters: [bad],
    });

    const res = await exec(env, { request: textRequest(BIG_TEXT) });
    assert.equal(res.produced_by.alias, "cheap");
    assert.equal(res.produced_by.fallback_from, "strong");
    const snap = env.budget.snapshot(env.config);
    assert.equal(snap.total_tokens, 2000);
    assert.equal(snap.by_alias.strong.errors, 1);
    assert.equal(snap.by_alias.cheap.calls, 1);
    assert.equal(snap.by_alias.cheap.fallbacks, 1);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("failed calls leak no reservation: the next call can use the full budget", async () => {
    let calls = 0;
    const env = makeEnv({
      handler: async () => {
        calls += 1;
        if (calls === 1) throw new SwarmAdapterError({ code: "server_error", message: "boom", retryable: true });
        return { text: "ok", usage: PROBE_USAGE };
      },
      retry: { max_attempts_per_model: 1 },
      budgets: { token_budget_total: 10000 },
    });

    await assert.rejects(() => exec(env, { request: textRequest(BIG_TEXT) }));
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
    assert.equal(env.budget.snapshot(env.config).total_tokens, 0);

    await exec(env, { request: textRequest(BIG_TEXT) });
    assert.equal(env.budget.snapshot(env.config).total_tokens, 2000);
  });

  it("freezes optional work against committed + reserved, not committed alone", async () => {
    const env = makeEnv({
      handler: async () => {
        await sleep(40);
        return { text: "ok", usage: PROBE_USAGE };
      },
      budgets: { token_budget_total: 5900 },
    });

    const inflight = exec(env, { request: textRequest(BIG_TEXT) });
    await sleep(10); // reservation is held while the call is in flight
    assert.ok(env.budget.getReserved().tokens > 0);
    await assert.rejects(
      () => exec(env, { optional_work: true, agent: { agent_id: "a2", tier: "specialist" } }),
      /frozen/
    );
    await inflight;
    assert.equal(env.budget.snapshot(env.config).total_tokens, 2000);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("truthfully reconciles actual usage beyond a shrunk reservation, then rejects new work", async () => {
    const env = makeEnv({
      handler: async () => ({ text: "ok", usage: { input_tokens: 4800, output_tokens: 400 } }),
      budgets: { token_budget_total: 5000 },
    });

    // Reservation shrinks to the 5,000 remaining; the provider actually uses
    // 5,200. Settlement records the truth (bounded overshoot of the in-flight
    // attempt), and admission rejects everything afterwards.
    await exec(env, { request: textRequest(BIG_TEXT) });
    const snap = env.budget.snapshot(env.config);
    assert.equal(snap.total_tokens, 5200);
    await assert.rejects(() => exec(env, { request: textRequest(BIG_TEXT) }), isBudgetExceeded);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("aborts a tool loop when the budget can no longer afford the next iteration", async () => {
    let calls = 0;
    const env = makeEnv({
      caps: { structured_output: "none", tool_calling: true },
      handler: async () => {
        calls += 1;
        if (calls === 1) {
          return { text: "", tool_calls: [{ id: "t1", name: "lookup", input: {} }], stop_reason: "tool_use", usage: { input_tokens: 2000, output_tokens: 200 } };
        }
        return { text: "done", usage: { input_tokens: 500, output_tokens: 100 } };
      },
      budgets: { token_budget_total: 3000 },
    });

    await assert.rejects(
      () =>
        exec(env, {
          request: {
            ...textRequest(BIG_TEXT),
            tools: [{ name: "lookup", description: "lookup", input_schema: { type: "object" } }],
          },
          callbacks: { toolExecutor: async () => ({ answer: 42 }) },
        }),
      isBudgetExceeded
    );

    // The second provider call was never admitted; the first is fully settled.
    assert.equal(calls, 1);
    assert.equal(env.budget.snapshot(env.config).total_tokens, 2200);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });
});

describe("Admission: unknown usage handling", () => {
  function usageBrokenAdapter(id: string, inner: MockAdapter, mode: "missing" | "partial"): ProviderAdapter {
    return {
      id,
      validate: (entry) => inner.validate(entry),
      capabilities: (entry) => inner.capabilities(entry),
      async complete(req, entry, ctx) {
        const r = await inner.complete(req, entry, ctx);
        const usage =
          mode === "missing"
            ? (undefined as unknown as Usage)
            : { input_tokens: 100, output_tokens: Number.NaN };
        return { ...r, usage, provider: id };
      },
      mapError: (e) => mapHttpError(e),
    };
  }

  it("substitutes estimates and flags them when usage is missing entirely", async () => {
    const inner = new MockAdapter("mock", async () => ({ text: "hello world" }));
    const env = makeEnv({
      models: { m: { provider: "nousage", model: "x" } },
      extraAdapters: [usageBrokenAdapter("nousage", inner, "missing")],
    });

    const events: string[] = [];
    const logs: Usage[] = [];
    await exec(env, {
      callbacks: { onEvent: (t) => events.push(t), onLog: (e) => logs.push(e.usage) },
    });

    assert.ok(events.includes("usage_estimated"));
    const snap = env.budget.snapshot(env.config);
    assert.ok(snap.total_tokens > 0);
    assert.equal(logs[0].estimated, true);
    assert.equal(snap.by_alias.m.calls, 1);
  });

  it("keeps valid fields and replaces invalid ones (NaN output tokens)", async () => {
    const inner = new MockAdapter("mock", async () => ({ text: "hello world" }));
    const env = makeEnv({
      models: { m: { provider: "partialusage", model: "x" } },
      extraAdapters: [usageBrokenAdapter("partialusage", inner, "partial")],
    });

    const logs: Usage[] = [];
    await exec(env, { callbacks: { onLog: (e) => logs.push(e.usage) } });
    assert.equal(logs[0].input_tokens, 100);
    assert.ok(Number.isFinite(logs[0].output_tokens) && logs[0].output_tokens > 0);
    assert.equal(logs[0].estimated, true);
  });
});

describe("Admission: BudgetTracker.restore recovery", () => {
  it("round-trips a snapshot into a fresh tracker", async () => {
    const env = makeEnv({
      handler: async () => ({ text: "ok", usage: PROBE_USAGE }),
      budgets: { token_budget_total: 10000, cost_ceiling: 50 },
    });
    await exec(env, { agent: { agent_id: "a1", tier: "specialist", team_id: "team_x" } });
    await exec(env, { agent: { agent_id: "a2", tier: "specialist", team_id: "team_x" } });
    const snap = env.budget.snapshot(env.config);

    const restored = new BudgetTracker();
    restored.restore(snap);
    assert.deepEqual(restored.snapshot(env.config), snap);
    assert.deepEqual(restored.getReserved(), { tokens: 0, cost: 0 });

    // Restored accounting keeps enforcing the budget: 4,000/10,000 used.
    assert.equal(restored.snapshot(env.config).total_tokens, 4000);
    const reservation = restored.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 1000, output_tokens: 1000 });
    assert.equal(reservation.tokens, 2000);
    restored.release(reservation);
  });

  it("preserves threshold flags so optional work stays frozen after recovery", async () => {
    const env = makeEnv({
      handler: async () => ({ text: "ok", usage: { input_tokens: 500, output_tokens: 460 } }),
      budgets: { token_budget_total: 1000 },
    });
    await exec(env);
    const snap = env.budget.snapshot(env.config);
    assert.equal(snap.freeze_95_triggered, true);

    const restored = new BudgetTracker();
    restored.restore(snap);
    assert.equal(restored.freeze95Triggered, true);
    assert.throws(
      () => restored.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 1, output_tokens: 1 }, { optional: true }),
      /frozen/
    );
  });

  it("refuses to restore over in-flight reservations and rejects malformed snapshots", () => {
    const env = makeEnv({ budgets: { token_budget_total: 10000 } });
    const tracker = new BudgetTracker();
    const reservation = tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 100, output_tokens: 100 });
    assert.throws(() => tracker.restore(env.budget.snapshot(env.config)), /in flight/);
    tracker.release(reservation);
    tracker.restore(env.budget.snapshot(env.config)); // now allowed

    const bad = env.budget.snapshot(env.config);
    assert.throws(() => new BudgetTracker().restore({ ...bad, total_tokens: -5 }), /invalid/);
    assert.throws(() => new BudgetTracker().restore({ ...bad, total_cost: Number.NaN }), /invalid/);
    const badBucket = structuredClone(bad);
    badBucket.by_alias.m = { ...badBucket.by_alias.m, calls: -1 };
    assert.throws(() => new BudgetTracker().restore(badBucket), /invalid/);
  });
});

describe("Admission: privacy-safe routing through the pipeline", () => {
  it("default_private routes to a private-tagged fallback without explicit requirements", async () => {
    const env = makeEnv({
      models: {
        cloud: { provider: "mock", model: "c", tags: ["general"] },
        local: { provider: "mock", model: "l", tags: ["private", "general"] },
      },
      fallbacks: { cloud: ["local"] },
      privacy: { default_private: true },
      handler: async () => ({ text: "ok", usage: PROBE_USAGE }),
    });

    const res = await exec(env);
    assert.equal(res.produced_by.alias, "local");
  });

  it("refuses private work when no private-tagged model exists", async () => {
    const env = makeEnv({
      models: { cloud: { provider: "mock", model: "c", tags: ["general"] } },
      privacy: { default_private: true },
    });
    await assert.rejects(() => exec(env), /private|capable/i);
  });

  it("explicit private_only requirement never leaks to an untagged primary", async () => {
    const env = makeEnv({
      models: {
        cloud: { provider: "mock", model: "c", tags: ["general"] },
        local: { provider: "mock", model: "l", tags: ["private"] },
      },
      fallbacks: { cloud: ["local"] },
      handler: async () => ({ text: "ok", usage: PROBE_USAGE }),
    });
    const res = await exec(env, { requirements: { private_only: true } });
    assert.equal(res.produced_by.alias, "local");
    assert.equal(env.mock.calls.every((c) => (c.entry.tags ?? []).includes("private")), true);
  });
});

describe("Admission: abort handling", () => {
  it("aborts a queued call without leaking slots or reservations", async () => {
    let active = 0;
    let peak = 0;
    const env = makeEnv({
      handler: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await sleep(80);
        active -= 1;
        return { text: "ok", usage: PROBE_USAGE };
      },
      models: { m: { provider: "mock", model: "m1", limits: { max_concurrent: 1 } } },
    });

    const controller = new AbortController();
    const first = exec(env, { agent: { agent_id: "a1", tier: "specialist" } });
    const second = exec(env, { agent: { agent_id: "a2", tier: "specialist" }, abort: controller.signal });
    setTimeout(() => controller.abort(), 10);

    await assert.rejects(() => second, /abort/i);
    await first;
    const third = await exec(env, { agent: { agent_id: "a3", tier: "specialist" } });
    assert.equal(third.response.text, "ok");
    assert.equal(peak, 1);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
    assert.equal(env.budget.snapshot(env.config).total_tokens, 4000);
  });
});
