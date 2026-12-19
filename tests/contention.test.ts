import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AdapterRegistry, MockAdapter, mapHttpError } from "../src/adapters/index.js";
import { BudgetTracker, CallPipeline } from "../src/routing/pipeline.js";
import { DEFAULT_LIMITS, ModelRouter, normalizeSwarmConfig } from "../src/routing/router.js";
import { SwarmAdapterError } from "../src/types.js";
import type { CallContext, Capabilities, ModelEntry, NormalizedRequest, ProviderAdapter, SwarmConfig, Usage } from "../src/types.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function textRequest(text: string): NormalizedRequest {
  return { system: "s", messages: [{ role: "user", content: [{ type: "text", text }] }] };
}

// ~1601 estimated input tokens; each settled probe call uses exactly 2000.
const BIG_TEXT = "x".repeat(6400);
const PROBE_USAGE: Usage = { input_tokens: 1600, output_tokens: 400 };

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
  models?: Record<string, ModelEntry>;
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
    skip_validation_pings: true,
  });
  return { pipeline, config, budget: new BudgetTracker(), mock };
}

function exec(env: Env, overrides: Partial<Parameters<CallPipeline["execute"]>[0]> = {}) {
  return env.pipeline.execute({
    swarm_id: "sw_contention",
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

function burst(env: Env, n: number) {
  return Promise.allSettled(
    Array.from({ length: n }, (_, i) =>
      exec(env, { request: textRequest(BIG_TEXT), agent: { agent_id: `sp_${i}`, tier: "specialist" }, task_id: `t_${i}` })
    )
  );
}

function countOk(settled: PromiseSettledResult<unknown>[]): number {
  return settled.filter((s) => s.status === "fulfilled").length;
}

function assertAllFailuresBudgetExceeded(settled: PromiseSettledResult<unknown>[]): void {
  for (const f of settled.filter((s) => s.status === "rejected")) {
    assert.ok(isBudgetExceeded((f as PromiseRejectedResult).reason), `expected budget_exceeded, got: ${(f as PromiseRejectedResult).reason}`);
  }
}

describe("Contention: pending settlements admit affordable calls", () => {
  it("30-way burst: all 5 affordable 2000-token calls complete against a 10,000-token budget", { timeout: 15000 }, async () => {
    const env = makeEnv({
      handler: async () => {
        await sleep(5);
        return { text: "ok", usage: PROBE_USAGE };
      },
      budgets: { token_budget_total: 10000 },
    });

    const started = Date.now();
    const settled = await burst(env, 30);
    const elapsed = Date.now() - started;

    assert.equal(countOk(settled), 5, "every affordable call must complete, not fail-fast on transient contention");
    assertAllFailuresBudgetExceeded(settled);
    const snap = env.budget.snapshot(env.config);
    assert.equal(snap.total_tokens, 10000);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
    assert.ok(elapsed < 5000, `burst took ${elapsed}ms; contention waits must stay bounded`);
  });

  it("serial specialist cap: 30-way burst still completes exactly the 5 affordable calls", { timeout: 15000 }, async () => {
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
      budgets: { token_budget_total: 10000 },
      limits: { max_concurrent_specialists: 1 },
    });

    const settled = await burst(env, 30);
    assert.equal(peak, 1);
    assert.equal(countOk(settled), 5);
    assertAllFailuresBudgetExceeded(settled);
    assert.equal(env.budget.snapshot(env.config).total_tokens, 10000);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("serial model cap: 30-way burst still completes exactly the 5 affordable calls", { timeout: 15000 }, async () => {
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
      budgets: { token_budget_total: 10000 },
      models: { m: { provider: "mock", model: "m1", limits: { max_concurrent: 1 } } },
    });

    const settled = await burst(env, 30);
    assert.equal(peak, 1);
    assert.equal(countOk(settled), 5);
    assertAllFailuresBudgetExceeded(settled);
    assert.equal(env.budget.snapshot(env.config).total_tokens, 10000);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("small-prompt burst: shrunk reservations cannot stack overshoots past the budget", { timeout: 15000 }, async () => {
    // Tiny prompts leave large output headroom, so several calls could be
    // admitted with heavily shrunk reservations near exhaustion. Each may
    // still settle at the full 2000-token usage: outstanding overshoot
    // exposure must block further admissions instead of stacking lies.
    const env = makeEnv({
      handler: async () => {
        await sleep(5);
        return { text: "ok", usage: PROBE_USAGE };
      },
      budgets: { token_budget_total: 10000 },
    });

    const settled = await Promise.allSettled(
      Array.from({ length: 30 }, (_, i) =>
        exec(env, { agent: { agent_id: `sp_${i}`, tier: "specialist" }, task_id: `t_${i}` })
      )
    );
    assert.equal(countOk(settled), 5, "the budget funds exactly five 2000-token calls");
    assertAllFailuresBudgetExceeded(settled);
    assert.equal(env.budget.snapshot(env.config).total_tokens, 10000);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("sustained burst: staggered waves keep filling freed headroom until the budget is spent", { timeout: 15000 }, async () => {
    const env = makeEnv({
      handler: async () => {
        await sleep(15);
        return { text: "ok", usage: PROBE_USAGE };
      },
      budgets: { token_budget_total: 20000 },
    });

    const pending: Array<Promise<unknown>> = [];
    for (let wave = 0; wave < 5; wave++) {
      for (let i = 0; i < 8; i++) {
        const n = wave * 8 + i;
        pending.push(
          exec(env, { request: textRequest(BIG_TEXT), agent: { agent_id: `sp_${n}`, tier: "specialist" }, task_id: `t_${n}` }).catch((e) => e)
        );
      }
      await sleep(10);
    }
    const results = await Promise.all(pending);
    const failures = results.filter((r) => r instanceof SwarmAdapterError);
    assert.equal(results.length - failures.length, 10, "all 10 affordable calls across waves must complete");
    for (const f of failures) assert.ok(isBudgetExceeded(f), `expected budget_exceeded, got: ${f}`);
    assert.equal(env.budget.snapshot(env.config).total_tokens, 20000);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("tool-loop iteration waits for another call's settlement under a provider cap (no deadlock)", { timeout: 15000 }, async () => {
    let aCalls = 0;
    let totalAtSecondA = -1;
    const env = makeEnv({
      caps: { structured_output: "none", tool_calling: true },
      handler: async (_req, _entry, ctx: CallContext) => {
        if (ctx.agent_id === "A") {
          aCalls += 1;
          if (aCalls === 1) {
            return { text: "", tool_calls: [{ id: "t1", name: "lookup", input: { q: "x" } }], stop_reason: "tool_use", usage: PROBE_USAGE };
          }
          // The second iteration may only be admitted after B's settlement
          // freed headroom; A waits for it while holding its provider slot.
          totalAtSecondA = env.budget.snapshot(env.config).total_tokens;
          return { text: "done", usage: PROBE_USAGE };
        }
        await sleep(40);
        return { text: "ok", usage: PROBE_USAGE };
      },
      budgets: { token_budget_total: 6000, per_provider: { mock: { max_concurrent: 2 } } },
    });

    const [resA, resB] = await Promise.all([
      exec(env, {
        agent: { agent_id: "A", tier: "specialist" },
        request: {
          ...textRequest("x".repeat(4000)),
          tools: [{ name: "lookup", description: "lookup", input_schema: { type: "object" } }],
        },
        callbacks: { toolExecutor: async () => { await sleep(5); return { answer: 42 }; } },
      }),
      exec(env, { agent: { agent_id: "B", tier: "specialist" }, request: textRequest(BIG_TEXT) }),
    ]);

    assert.equal(resA.response.text, "done");
    assert.equal(resB.response.text, "ok");
    assert.equal(totalAtSecondA, 4000, "A's second iteration must run only after B settled");
    assert.equal(env.mock.calls.length, 3);
    assert.equal(env.budget.snapshot(env.config).total_tokens, 6000);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });
});

describe("Contention: bounded cancellation and bounded waits", () => {
  it("abort while waiting rejects promptly and leaks no reservation or waiter", { timeout: 5000 }, async () => {
    const env = makeEnv({ budgets: { token_budget_total: 2000 } });
    const tracker = env.budget;
    const held = tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 1000, output_tokens: 1000 });

    const controller = new AbortController();
    const waiting = tracker.reserve(env.config, "m", "specialist", undefined, { input_tokens: 1000, output_tokens: 1000 }, { abort: controller.signal, wait_ms: 5000 });
    await sleep(10);
    controller.abort();
    await assert.rejects(() => waiting, /abort/i);
    assert.equal(tracker.getReserved().tokens, 2000, "aborting a waiter must not touch the in-flight reservation");

    tracker.settle(env.config, held, { input_tokens: 400, output_tokens: 400 }, false, false);
    const admitted = await tracker.reserve(env.config, "m", "specialist", undefined, { input_tokens: 1000, output_tokens: 1000 });
    assert.equal(admitted.tokens, 1200, "the cancelled waiter left no stale queue entry; headroom is reusable");
    tracker.release(admitted);
    assert.deepEqual(tracker.getReserved(), { tokens: 0, cost: 0 });
  });

  it("bounded wait gives up with budget_exceeded when no settlement arrives", { timeout: 5000 }, async () => {
    const env = makeEnv({ budgets: { token_budget_total: 2000 } });
    const tracker = env.budget;
    const held = tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 1000, output_tokens: 1000 });

    const started = Date.now();
    await assert.rejects(
      () => tracker.reserve(env.config, "m", "specialist", undefined, { input_tokens: 1000, output_tokens: 1000 }, { wait_ms: 60 }),
      isBudgetExceeded
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 55 && elapsed < 1500, `wait must honor its bound, took ${elapsed}ms`);
    assert.equal(tracker.getReserved().tokens, 2000, "a timed-out waiter holds no reservation");

    tracker.release(held);
    const admitted = await tracker.reserve(env.config, "m", "specialist", undefined, { input_tokens: 1000, output_tokens: 1000 });
    assert.equal(admitted.tokens, 2000);
    tracker.release(admitted);
  });

  it("pipeline abort mid-burst: cancelled waiter rejects, remaining affordable calls complete", { timeout: 15000 }, async () => {
    const env = makeEnv({
      handler: async () => {
        await sleep(30);
        return { text: "ok", usage: PROBE_USAGE };
      },
      budgets: { token_budget_total: 12000 },
    });

    const controller = new AbortController();
    const pending = Array.from({ length: 6 }, (_, i) =>
      exec(env, {
        request: textRequest(BIG_TEXT),
        agent: { agent_id: `sp_${i}`, tier: "specialist" },
        task_id: `t_${i}`,
        ...(i === 2 ? { abort: controller.signal } : {}),
      })
    );
    await sleep(10);
    controller.abort();
    const settled = await Promise.allSettled(pending);

    assert.equal(settled[2].status, "rejected");
    assert.match(String((settled[2] as PromiseRejectedResult).reason.message), /abort/i);
    assert.equal(countOk(settled), 5, "cancelling one waiter must not starve the other affordable calls");
    assert.equal(env.budget.snapshot(env.config).total_tokens, 10000);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });

    // Slots and waiter queue are healthy after the cancellation.
    env.mock.setHandler(async () => ({ text: "ok", usage: { input_tokens: 100, output_tokens: 50 } }));
    await exec(env, { agent: { agent_id: "after", tier: "specialist" } });
    assert.equal(env.budget.snapshot(env.config).total_tokens, 10150);
  });
});

describe("Contention: fail-fast preserved", () => {
  it("committed usage alone ruling out the call rejects immediately despite pending reservations", { timeout: 5000 }, async () => {
    const env = makeEnv({ budgets: { token_budget_total: 1000 } });
    const tracker = env.budget;
    tracker.record(env.config, "m", "specialist", undefined, { input_tokens: 900, output_tokens: 0 }, false, false);
    const held = tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 50, output_tokens: 50 });

    const started = Date.now();
    await assert.rejects(
      () => tracker.reserve(env.config, "m", "specialist", undefined, { input_tokens: 500, output_tokens: 500 }, { wait_ms: 5000 }),
      isBudgetExceeded
    );
    assert.ok(Date.now() - started < 50, "permanently unaffordable calls must not wait");
    tracker.release(held);
  });

  it("nothing in flight: reserve fails fast like tryReserve", { timeout: 5000 }, async () => {
    const env = makeEnv({ budgets: { token_budget_total: 1000 } });
    const tracker = env.budget;
    tracker.record(env.config, "m", "specialist", undefined, { input_tokens: 1000, output_tokens: 0 }, false, false);

    const started = Date.now();
    await assert.rejects(
      () => tracker.reserve(env.config, "m", "specialist", undefined, { input_tokens: 10, output_tokens: 10 }, { wait_ms: 5000 }),
      isBudgetExceeded
    );
    assert.ok(Date.now() - started < 50);
  });

  it("optional work stays frozen immediately even when settlements could drop below 95%", { timeout: 5000 }, async () => {
    const env = makeEnv({ budgets: { token_budget_total: 1000 } });
    const tracker = env.budget;
    const held = tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 960, output_tokens: 0 });

    const started = Date.now();
    await assert.rejects(
      () => tracker.reserve(env.config, "m", "specialist", undefined, { input_tokens: 10, output_tokens: 10 }, { optional: true, wait_ms: 5000 }),
      /frozen/
    );
    assert.ok(Date.now() - started < 50, "optional work must never wait out the freeze");
    tracker.release(held);
  });

  it("tryReserve stays synchronous and race-free", () => {
    const env = makeEnv({ budgets: { token_budget_total: 100 } });
    const tracker = env.budget;
    const first = tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 60, output_tokens: 60 });
    assert.equal(first.tokens, 100);
    assert.throws(() => tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 10, output_tokens: 10 }), isBudgetExceeded);
    tracker.release(first);
    assert.deepEqual(tracker.getReserved(), { tokens: 0, cost: 0 });
  });

  it("a failed in-flight call releases its reservation and admits a waiter", { timeout: 5000 }, async () => {
    const env = makeEnv({ budgets: { token_budget_total: 2000 } });
    const tracker = env.budget;
    const held = tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 1000, output_tokens: 1000 });
    const waiting = tracker.reserve(env.config, "m", "specialist", undefined, { input_tokens: 1000, output_tokens: 1000 }, { wait_ms: 5000 });
    await sleep(10);
    tracker.release(held); // failed call: usage never recorded
    const admitted = await waiting;
    assert.equal(admitted.tokens, 2000);
    tracker.release(admitted);
    assert.deepEqual(tracker.getReserved(), { tokens: 0, cost: 0 });
    assert.equal(tracker.snapshot(env.config).total_tokens, 0);
  });

  it("settlement below the worst-case estimate admits a queued waiter", { timeout: 5000 }, async () => {
    const env = makeEnv({ budgets: { token_budget_total: 4000 } });
    const tracker = env.budget;
    const held = tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 1500, output_tokens: 2000 });
    assert.equal(held.tokens, 3500);
    const waiting = tracker.reserve(env.config, "m", "specialist", undefined, { input_tokens: 1500, output_tokens: 500 }, { wait_ms: 5000 });
    await sleep(10);
    tracker.settle(env.config, held, { input_tokens: 1000, output_tokens: 500 }, false, false);
    const admitted = await waiting;
    assert.equal(admitted.tokens, 2000);
    assert.equal(tracker.snapshot(env.config).total_tokens, 1500);
    tracker.release(admitted);
    assert.deepEqual(tracker.getReserved(), { tokens: 0, cost: 0 });
  });
});

describe("Contention: fairness", () => {
  it("queued waiters are admitted in FIFO order as settlements free headroom", { timeout: 5000 }, async () => {
    const env = makeEnv({ budgets: { token_budget_total: 5000 } });
    const tracker = env.budget;
    const held = tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 2000, output_tokens: 2000 });

    const order: string[] = [];
    const waiter = (name: string) =>
      tracker.reserve(env.config, "m", "specialist", undefined, { input_tokens: 1500, output_tokens: 500 }, { wait_ms: 5000 }).then((r) => {
        order.push(name);
        return r;
      });
    const p1 = waiter("w1");
    const p2 = waiter("w2");
    const p3 = waiter("w3");
    await sleep(20);

    tracker.settle(env.config, held, { input_tokens: 500, output_tokens: 500 }, false, false);
    const r1 = await p1;
    const r2 = await p2;
    await sleep(10);
    assert.deepEqual(order, ["w1", "w2"], "headroom goes to the earliest waiters first");

    tracker.release(r1);
    const r3 = await p3;
    assert.deepEqual(order, ["w1", "w2", "w3"]);
    assert.equal(r1.tokens, 2000);
    assert.equal(r2.tokens, 2000);
    assert.equal(r3.tokens, 2000);
    tracker.release(r2);
    tracker.release(r3);
    assert.deepEqual(tracker.getReserved(), { tokens: 0, cost: 0 });
  });

  it("a late small arrival is served without starving behind larger queued waiters", { timeout: 5000 }, async () => {
    const env = makeEnv({ budgets: { token_budget_total: 3000 } });
    const tracker = env.budget;
    const held = tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 1000, output_tokens: 1000 });

    let bigDone = false;
    const big = tracker.reserve(env.config, "m", "specialist", undefined, { input_tokens: 1500, output_tokens: 500 }, { wait_ms: 5000 });
    big.then(() => { bigDone = true; }, () => { bigDone = true; });
    const small = tracker.reserve(env.config, "m", "specialist", undefined, { input_tokens: 500, output_tokens: 500 }, { wait_ms: 5000 });
    const rs = await small;
    assert.equal(rs.tokens, 1000, "free headroom that fits the small call must not idle behind the big waiter");
    await sleep(10);
    assert.equal(bigDone, false);

    tracker.settle(env.config, held, { input_tokens: 500, output_tokens: 500 }, false, false);
    await sleep(10);
    assert.equal(bigDone, false, "big waiter keeps waiting while a settlement could still help");
    tracker.settle(env.config, rs, { input_tokens: 500, output_tokens: 500 }, false, false);
    await assert.rejects(() => big, isBudgetExceeded); // committed usage now rules it out permanently
    assert.equal(tracker.snapshot(env.config).total_tokens, 2000);
    assert.deepEqual(tracker.getReserved(), { tokens: 0, cost: 0 });
  });
});

describe("Contention: adversarial usage", () => {
  it("provider overshoot beyond a shrunk reservation is recorded truthfully (no undercount)", { timeout: 5000 }, async () => {
    const env = makeEnv({
      handler: async () => ({ text: "ok", usage: { input_tokens: 4800, output_tokens: 2400 } }),
      budgets: { token_budget_total: 5000 },
    });
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    await exec(env, { request: textRequest(BIG_TEXT), callbacks: { onEvent: (type, payload) => events.push({ type, payload }) } });

    assert.equal(env.mock.calls[0].req.params?.max_tokens, 3399, "wire cap must match the shrunk reservation");
    assert.equal(env.budget.snapshot(env.config).total_tokens, 7200, "actual usage is recorded, not clamped to the reservation");
    // Reserved cost is the estimate's cost (5697 tokens * 0.2/1k = 1.1394);
    // actual cost 7200 * 0.2/1k = 1.44, so the truthful overshoot is 0.3006.
    assert.deepEqual(env.budget.getOverspend(), { tokens: 2200, cost: 0.3006, calls: 1 });
    const overspend = events.filter((e) => e.type === "budget_overspend");
    assert.equal(overspend.length, 1);
    assert.equal(overspend[0].payload.overshoot_tokens, 2200);
    await assert.rejects(() => exec(env, { request: textRequest(BIG_TEXT) }), isBudgetExceeded);
  });

  it("lying provider under contention: waiters see truthful committed usage and fail fast", { timeout: 5000 }, async () => {
    const env = makeEnv({
      handler: async () => {
        await sleep(10);
        return { text: "ok", usage: { input_tokens: 5000, output_tokens: 3000 } };
      },
      budgets: { token_budget_total: 6000 },
    });

    const settled = await burst(env, 2);
    assert.equal(countOk(settled), 1);
    assertAllFailuresBudgetExceeded(settled);
    assert.equal(env.budget.snapshot(env.config).total_tokens, 8000, "the lie is fully accounted, never undercounted");
    assert.equal(env.budget.getOverspend().tokens, 2303);
    assert.equal(env.budget.getOverspend().calls, 1);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("cost-ceiling contention resolves on settlement and records cost overshoot truthfully", { timeout: 5000 }, async () => {
    const env = makeEnv({
      handler: async () => {
        await sleep(10);
        return { text: "ok", usage: { input_tokens: 1600, output_tokens: 300 } };
      },
      budgets: { cost_ceiling: 2, cost_units: { m: { in: 1, out: 2 } } },
    });

    const settled = await burst(env, 2);
    assert.equal(countOk(settled), 1);
    assertAllFailuresBudgetExceeded(settled);
    const snap = env.budget.snapshot(env.config);
    assert.equal(snap.total_cost, 2.2, "actual cost 1.6 + 0.6 recorded even though the ceiling was 2.0");
    assert.equal(env.budget.getOverspend().cost, 0.2);
    assert.equal(env.budget.getOverspend().calls, 1);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("missing usage under contention is estimated and accounted, never zero", { timeout: 5000 }, async () => {
    const inner = new MockAdapter("mock", async () => ({ text: "ok" }));
    const nousage: ProviderAdapter = {
      id: "nousage",
      validate: (entry) => inner.validate(entry),
      capabilities: (entry) => inner.capabilities(entry),
      async complete(req, entry, ctx) {
        const r = await inner.complete(req, entry, ctx);
        return { ...r, usage: undefined as unknown as Usage, provider: "nousage" };
      },
      mapError: (e) => mapHttpError(e),
    };
    const env = makeEnv({
      models: { m: { provider: "nousage", model: "x" } },
      extraAdapters: [nousage],
      budgets: { token_budget_total: 4000 },
    });

    const logs: Usage[] = [];
    const settled = await Promise.allSettled(
      Array.from({ length: 2 }, (_, i) =>
        exec(env, {
          request: textRequest(BIG_TEXT),
          agent: { agent_id: `sp_${i}`, tier: "specialist" },
          callbacks: { onLog: (e) => logs.push(e.usage) },
        })
      )
    );
    assert.equal(countOk(settled), 2, "the waiter is admitted once the first call settles its estimated usage");
    assert.equal(env.budget.snapshot(env.config).total_tokens, 3204);
    assert.equal(logs.length, 2);
    for (const usage of logs) assert.equal(usage.estimated, true);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("shrunk reservations clamp the wire max_tokens", { timeout: 5000 }, async () => {
    const env = makeEnv({
      handler: async () => ({ text: "ok", usage: PROBE_USAGE }),
      budgets: { token_budget_total: 2000 },
    });
    await exec(env, { request: textRequest(BIG_TEXT) });
    assert.equal(env.mock.calls[0].req.params?.max_tokens, 399);
    assert.equal(env.budget.snapshot(env.config).total_tokens, 2000);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });
});
