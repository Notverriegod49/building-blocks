/**
 * Budget guarantee-boundary tests (judge round 3, packet B). Fully offline:
 * MockAdapter only, no live providers.
 *
 * Default mode boundary: admission is race-free for tokens AND cost; a shrunk
 * reservation holds all remaining headroom so overshoot exposure cannot stack;
 * a cap-ignoring provider can overshoot by at most the single outstanding
 * exposure, which is recorded truthfully (never truncated), quantified via
 * getExposure/getOverspend, and stops every further admission, retry,
 * fallback, tool iteration and repair.
 *
 * Conservative mode boundary (opt-in): reservations never shrink and cover an
 * explicit configured per-call worst case, so settled totals stay <= the
 * limits even when providers ignore the wire cap, as long as actual usage
 * stays within that worst case.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AdapterRegistry, MockAdapter, estimateRequestTokens } from "../src/adapters/index.js";
import { BudgetTracker, CallPipeline, budgetTrackerOptionsFromConfig } from "../src/routing/pipeline.js";
import { DEFAULT_LIMITS, ModelRouter, normalizeSwarmConfig } from "../src/routing/router.js";
import { SwarmAdapterError } from "../src/types.js";
import type { Capabilities, ModelEntry, NormalizedRequest, SwarmConfig, Usage } from "../src/types.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function textRequest(text: string): NormalizedRequest {
  return { system: "s", messages: [{ role: "user", content: [{ type: "text", text }] }] };
}

// Small prompt: system "s" + "hi" => estimateRequestTokens == 1.
// With params.max_tokens = 99 the full per-call estimate is exactly 100 tokens.
const SMALL_OUT = 99;
const SMALL_USAGE: Usage = { input_tokens: 1, output_tokens: SMALL_OUT };
const LOOKUP_TOOLS = [{ name: "lookup", description: "lookup", input_schema: { type: "object" } }];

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
  models?: Record<string, ModelEntry>;
  fallbacks?: Record<string, string[]>;
  extraAdapters?: Array<{ id: string; adapter: MockAdapter }>;
  tracker?: BudgetTracker;
} = {}): Env {
  const mock = new MockAdapter("mock", opts.handler, opts.caps);
  const adapters = new AdapterRegistry();
  adapters.register(mock);
  for (const extra of opts.extraAdapters ?? []) adapters.register(extra.adapter);
  const router = new ModelRouter(adapters);
  const pipeline = new CallPipeline(adapters, router);
  const models = opts.models ?? { m: { provider: "mock", model: "m1" } };
  const config = normalizeSwarmConfig({
    models,
    model_bindings: { tiers: { specialist: Object.keys(models)[0] } },
    budgets: opts.budgets,
    fallbacks: opts.fallbacks,
    skip_validation_pings: true,
  });
  return { pipeline, config, budget: opts.tracker ?? new BudgetTracker(), mock };
}

function exec(env: Env, overrides: Partial<Parameters<CallPipeline["execute"]>[0]> = {}) {
  return env.pipeline.execute({
    swarm_id: "sw_bb",
    config: env.config,
    limits: DEFAULT_LIMITS,
    budget: env.budget,
    agent: { agent_id: "a1", tier: "specialist" },
    request: { ...textRequest("hi"), params: { max_tokens: SMALL_OUT } },
    ...overrides,
  });
}

function smallBurst(env: Env, n: number) {
  return Promise.allSettled(
    Array.from({ length: n }, (_, i) =>
      exec(env, { agent: { agent_id: `sp_${i}`, tier: "specialist" }, task_id: `t_${i}` })
    )
  );
}

function isBudgetExceeded(e: unknown): boolean {
  return e instanceof SwarmAdapterError && e.code === "budget_exceeded";
}

function countOk(settled: PromiseSettledResult<unknown>[]): number {
  return settled.filter((s) => s.status === "fulfilled").length;
}

function assertAllFailuresBudgetExceeded(settled: PromiseSettledResult<unknown>[]): void {
  for (const f of settled.filter((s) => s.status === "rejected")) {
    assert.ok(isBudgetExceeded((f as PromiseRejectedResult).reason), `expected budget_exceeded, got: ${(f as PromiseRejectedResult).reason}`);
  }
}

describe("Budget boundaries: exact funded counts under 30-way parallel load", () => {
  it("tokens: 30 small-prompt calls fund exactly 5 full-estimate calls against a 500-token budget", { timeout: 15000 }, async () => {
    const env = makeEnv({
      handler: async () => {
        await sleep(5);
        return { text: "ok", usage: SMALL_USAGE };
      },
      budgets: { token_budget_total: 500 },
    });

    const settled = await smallBurst(env, 30);
    assert.equal(countOk(settled), 5, "the budget funds exactly five 100-token calls");
    assertAllFailuresBudgetExceeded(settled);
    const snap = env.budget.snapshot(env.config);
    assert.equal(snap.total_tokens, 500);
    assert.equal(env.mock.calls.length, 5, "exactly five provider calls");
    // Refused attempts are logged as zero-usage error entries, never as spend.
    assert.equal(snap.by_alias.m.errors, 25);
    assert.equal(snap.by_alias.m.input_tokens + snap.by_alias.m.output_tokens, 500);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
    assert.deepEqual(env.budget.getOverspend(), { tokens: 0, cost: 0, calls: 0 });
    assert.deepEqual(env.budget.getExposure(), { tokens: 0, cost: 0 });
    for (const call of env.mock.calls) {
      assert.ok((call.req.params?.max_tokens ?? Infinity) <= SMALL_OUT, "wire cap must never exceed the reservation's output headroom");
    }
  });

  it("cost: 30 small-prompt calls fund exactly 5 calls against a cost ceiling while tokens are ample", { timeout: 15000 }, async () => {
    // Rates of 1000/1k make cost units numerically equal tokens, so the cost
    // axis gates admission alone with exact integer arithmetic.
    const env = makeEnv({
      handler: async () => {
        await sleep(5);
        return { text: "ok", usage: SMALL_USAGE };
      },
      budgets: { token_budget_total: 1_000_000, cost_ceiling: 500, cost_units: { m: { in: 1000, out: 1000 } } },
    });

    const settled = await smallBurst(env, 30);
    assert.equal(countOk(settled), 5, "the cost ceiling funds exactly five 100-unit calls");
    assertAllFailuresBudgetExceeded(settled);
    const snap = env.budget.snapshot(env.config);
    assert.equal(snap.total_cost, 500);
    assert.equal(snap.total_tokens, 500);
    assert.equal(env.mock.calls.length, 5, "exactly five provider calls");
    assert.equal(snap.by_alias.m.errors, 25);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
    assert.deepEqual(env.budget.getOverspend(), { tokens: 0, cost: 0, calls: 0 });
  });

  it("cost overrun is contained independently of tokens: shrunk cost reservation, cap-ignoring provider", { timeout: 15000 }, async () => {
    const env = makeEnv({
      handler: async () => {
        await sleep(5);
        return { text: "ok", usage: SMALL_USAGE };
      },
      budgets: { token_budget_total: 1_000_000, cost_ceiling: 450, cost_units: { m: { in: 1000, out: 1000 } } },
    });

    const settled = await smallBurst(env, 30);
    assert.equal(countOk(settled), 5);
    assertAllFailuresBudgetExceeded(settled);
    const snap = env.budget.snapshot(env.config);
    // The fifth call's cost reservation shrank to the 50 remaining units; the
    // provider ignored the cost-derived wire cap and spent its full 100.
    assert.equal(snap.total_cost, 500, "actual cost is recorded truthfully, never clamped to the ceiling");
    assert.equal(snap.total_tokens, 500);
    assert.deepEqual(env.budget.getOverspend(), { tokens: 0, cost: 50, calls: 1 }, "only the shrunk call overshoots; exposure cannot stack");
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
    assert.deepEqual(env.budget.getExposure(), { tokens: 0, cost: 0 });
    assert.equal(env.mock.calls[4].req.params?.max_tokens, 49, "the shrunk cost reservation must clamp the wire cap to 50 - 1 input tokens");

    // Further spend is stopped: no new provider contact.
    const callsBefore = env.mock.calls.length;
    await assert.rejects(() => exec(env, { agent: { agent_id: "after", tier: "specialist" } }), isBudgetExceeded);
    assert.equal(env.mock.calls.length, callsBefore);
  });
});

describe("Budget boundaries: malicious provider overrun under parallel load (default mode)", () => {
  it("a cap-ignoring provider overshoots by at most the single outstanding exposure; overshoots never stack", { timeout: 15000 }, async () => {
    // 450 tokens fund four full 100-token reservations; the fifth shrinks to
    // 50 (exposure 50) and holds all remaining headroom. The provider ignores
    // the wire cap and settles every call at its full 100-token estimate.
    const env = makeEnv({
      handler: async () => {
        await sleep(5);
        return { text: "ok", usage: SMALL_USAGE };
      },
      budgets: { token_budget_total: 450 },
    });

    const settled = await smallBurst(env, 30);
    assert.equal(countOk(settled), 5);
    assertAllFailuresBudgetExceeded(settled);
    const snap = env.budget.snapshot(env.config);
    assert.equal(snap.total_tokens, 500, "truthful total: 450 committed headroom + the single 50-token exposure");
    assert.ok(snap.total_tokens <= 450 + 50, "overshoot must stay bounded by limit + one call's exposure, never N stacked exposures");
    assert.deepEqual(env.budget.getOverspend(), { tokens: 50, cost: 0, calls: 1 });
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
    assert.deepEqual(env.budget.getExposure(), { tokens: 0, cost: 0 });
    assert.equal(env.mock.calls[4].req.params?.max_tokens, 49, "the shrunk reservation clamps the wire cap");

    const callsBefore = env.mock.calls.length;
    await assert.rejects(() => exec(env, { agent: { agent_id: "after", tier: "specialist" } }), isBudgetExceeded);
    await assert.rejects(() => exec(env, { agent: { agent_id: "opt", tier: "specialist" }, optional_work: true }), isBudgetExceeded);
    assert.equal(env.mock.calls.length, callsBefore, "no further provider spend after the overrun settled");
  });

  it("over-reporting beyond the estimate is recorded in full and stops all further spend", { timeout: 15000 }, async () => {
    const env = makeEnv({
      handler: async () => ({ text: "ok", usage: { input_tokens: 5000, output_tokens: 5000 } }),
      budgets: { token_budget_total: 1000 },
    });
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    await exec(env, { callbacks: { onEvent: (type, payload) => events.push({ type, payload }) } });

    const snap = env.budget.snapshot(env.config);
    assert.equal(snap.total_tokens, 10000, "the lie is fully accounted, never truncated to the reservation or the limit");
    // Overshoot is measured against the 100-token reservation (10000 - 100).
    assert.deepEqual(env.budget.getOverspend(), { tokens: 9900, cost: 1.98, calls: 1 });
    const overspend = events.filter((e) => e.type === "budget_overspend");
    assert.equal(overspend.length, 1);
    assert.equal(overspend[0].payload.overshoot_tokens, 9900);

    // New work fails fast (no 30s contention wait): committed usage alone rules it out.
    const started = Date.now();
    await assert.rejects(() => exec(env, { agent: { agent_id: "after", tier: "specialist" } }), isBudgetExceeded);
    assert.ok(Date.now() - started < 1000, "post-overrun admission must fail fast, not wait for settlements");
    assert.equal(env.mock.calls.length, 1);
    await assert.rejects(() => exec(env, { agent: { agent_id: "opt", tier: "specialist" }, optional_work: true }), /frozen/);
    assert.equal(env.mock.calls.length, 1);
  });

  it("tool loop: a cap-ignoring iteration stops the loop before the next provider call", { timeout: 15000 }, async () => {
    const usages: Usage[] = [];
    const env = makeEnv({
      caps: { structured_output: "none", tool_calling: true },
      handler: async (req) => {
        const usage: Usage = { input_tokens: estimateRequestTokens(req), output_tokens: SMALL_OUT };
        usages.push(usage);
        return {
          text: "",
          tool_calls: [{ id: `t${usages.length}`, name: "lookup", input: { q: "x" } }],
          stop_reason: "tool_use",
          usage,
        };
      },
      budgets: { token_budget_total: 200 },
    });

    await assert.rejects(
      () =>
        exec(env, {
          request: { ...textRequest("hi"), tools: LOOKUP_TOOLS, params: { max_tokens: SMALL_OUT } },
          callbacks: { toolExecutor: async () => ({ answer: 42 }) },
        }),
      isBudgetExceeded
    );

    // Iteration 1 settled within its full reservation; iteration 2's
    // reservation shrank to the remaining tokens and the provider ignored
    // the wire cap, settling its full estimate. Iteration 3 was never admitted.
    // (Usage is captured at call time: the pipeline mutates the shared
    // messages array afterwards, so post-hoc req estimates are not valid.)
    assert.equal(env.mock.calls.length, 2, "the loop must stop before a third provider call");
    const actualTotal = usages.reduce((sum, u) => sum + u.input_tokens + u.output_tokens, 0);
    assert.equal(env.budget.snapshot(env.config).total_tokens, actualTotal, "actual usage recorded truthfully");
    assert.ok(actualTotal > 200, "the cap-ignoring iteration must have overshot the ceiling");
    const settled1 = usages[0].input_tokens + usages[0].output_tokens;
    const reserved2 = 200 - settled1;
    assert.equal(env.mock.calls[1].req.params?.max_tokens, reserved2 - usages[1].input_tokens, "iteration 2 wire cap equals its shrunk headroom");
    assert.deepEqual(env.budget.getOverspend(), { tokens: actualTotal - 200, cost: 0, calls: 1 });
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
    assert.deepEqual(env.budget.getExposure(), { tokens: 0, cost: 0 });
  });

  it("repair loop: budget exhaustion after the first call refuses the repair before any provider contact", { timeout: 15000 }, async () => {
    const request: NormalizedRequest = {
      ...textRequest("hi"),
      params: { max_tokens: SMALL_OUT },
      response_format: { type: "json", schema: { type: "object" } },
    };
    const estIn = estimateRequestTokens(request);
    const env = makeEnv({
      handler: async () => ({ text: "not json", usage: { input_tokens: estIn, output_tokens: SMALL_OUT } }),
      budgets: { token_budget_total: estIn + SMALL_OUT },
    });

    await assert.rejects(() => exec(env, { request }), isBudgetExceeded);
    assert.equal(env.mock.calls.length, 1, "the repair call must never reach the provider");
    assert.equal(env.budget.snapshot(env.config).total_tokens, estIn + SMALL_OUT);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
    assert.deepEqual(env.budget.getOverspend(), { tokens: 0, cost: 0, calls: 0 });
  });

  it("repair loop: a cap-ignoring repair overshoots truthfully and never funds a fallback call", { timeout: 15000 }, async () => {
    const cheapMock = new MockAdapter("cheap", async () => ({ text: "ok", usage: { input_tokens: 1, output_tokens: 1 } }));
    const usages: Usage[] = [];
    const env = makeEnv({
      handler: async (req) => {
        const usage: Usage = { input_tokens: estimateRequestTokens(req), output_tokens: SMALL_OUT };
        usages.push(usage);
        return { text: usages.length === 1 ? "not json" : "still not json", usage };
      },
      models: { m: { provider: "mock", model: "m1" }, cheap: { provider: "cheap", model: "c1" } },
      fallbacks: { m: ["cheap"] },
      extraAdapters: [{ id: "cheap", adapter: cheapMock }],
      budgets: { token_budget_total: 200 },
    });
    const events: string[] = [];
    const logs: Array<{ alias: string; error: { code: string } | null }> = [];

    await assert.rejects(
      () =>
        exec(env, {
          request: { ...textRequest("hi"), params: { max_tokens: SMALL_OUT }, response_format: { type: "json", schema: { type: "object" } } },
          callbacks: { onEvent: (t) => events.push(t), onLog: (e) => logs.push({ alias: e.alias, error: e.error }) },
        }),
      isBudgetExceeded
    );

    assert.equal(env.mock.calls.length, 2, "initial + repair only");
    assert.equal(cheapMock.calls.length, 0, "the fallback must be refused before any provider contact");
    assert.ok(events.includes("fallback_taken"), "the fallback switch is attempted but never funded");
    assert.ok(logs.some((l) => l.alias === "cheap" && l.error?.code === "budget_exceeded"));
    const actualTotal = usages.reduce((sum, u) => sum + u.input_tokens + u.output_tokens, 0);
    const snap = env.budget.snapshot(env.config);
    assert.equal(snap.total_tokens, actualTotal, "the repair overrun is recorded truthfully");
    assert.ok(actualTotal > 200);
    assert.equal(env.budget.getOverspend().calls, 1);
    assert.equal(env.budget.getOverspend().tokens, actualTotal - 200);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
    const estIn1 = estimateRequestTokens(env.mock.calls[0].req);
    const estInRepair = estimateRequestTokens(env.mock.calls[1].req);
    assert.equal(env.mock.calls[1].req.params?.max_tokens, 200 - (estIn1 + SMALL_OUT) - estInRepair);
  });
});

describe("Budget boundaries: outstanding exposure quantification", () => {
  it("getExposure reports desired - reserved while a shrunk call is in flight and blocks further admissions", () => {
    const env = makeEnv({ budgets: { token_budget_total: 1000 } });
    const tracker = env.budget;
    assert.deepEqual(tracker.getExposure(), { tokens: 0, cost: 0 });

    const held = tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 600, output_tokens: 600 });
    assert.equal(held.tokens, 1000, "the reservation shrinks to the remaining headroom");
    assert.deepEqual(tracker.getExposure(), { tokens: 200, cost: 0 }, "exposure = full estimate (1200) - reserved (1000)");
    assert.equal(tracker.getReserved().tokens, 1000);
    assert.throws(
      () => tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 1, output_tokens: 1 }),
      isBudgetExceeded,
      "no second call may be admitted while the exposure is outstanding"
    );

    tracker.settle(env.config, held, { input_tokens: 600, output_tokens: 600 }, false, false);
    assert.deepEqual(tracker.getExposure(), { tokens: 0, cost: 0 });
    assert.deepEqual(tracker.getOverspend(), { tokens: 200, cost: 0, calls: 1 });
    assert.equal(tracker.snapshot(env.config).total_tokens, 1200, "settling at the full estimate is recorded truthfully");
    assert.throws(() => tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 1, output_tokens: 1 }), isBudgetExceeded);
  });

  it("release clears exposure without recording usage, and the headroom becomes reusable", () => {
    const env = makeEnv({ budgets: { token_budget_total: 1000 } });
    const tracker = env.budget;
    const held = tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 600, output_tokens: 600 });
    assert.deepEqual(tracker.getExposure(), { tokens: 200, cost: 0 });
    tracker.release(held);
    assert.deepEqual(tracker.getExposure(), { tokens: 0, cost: 0 });
    assert.deepEqual(tracker.getReserved(), { tokens: 0, cost: 0 });
    const next = tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 600, output_tokens: 600 });
    assert.equal(next.tokens, 1000);
    tracker.release(next);
    assert.equal(tracker.snapshot(env.config).total_tokens, 0);
  });

  it("cost-axis exposure blocks token-rich calls until it settles", () => {
    const env = makeEnv({
      budgets: { token_budget_total: 100000, cost_ceiling: 1, cost_units: { m: { in: 1, out: 2 } } },
    });
    const tracker = env.budget;
    const held = tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 100, output_tokens: 1000 });
    assert.equal(held.tokens, 1100, "tokens fit fully");
    assert.equal(held.cost, 1, "cost shrinks to the ceiling");
    assert.deepEqual(tracker.getExposure(), { tokens: 0, cost: 1.1 });
    assert.throws(
      () => tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 1, output_tokens: 1 }),
      isBudgetExceeded,
      "ample token headroom must not admit a call while cost exposure holds the ceiling"
    );

    tracker.settle(env.config, held, { input_tokens: 100, output_tokens: 400 }, false, false);
    assert.deepEqual(tracker.getExposure(), { tokens: 0, cost: 0 });
    assert.deepEqual(tracker.getOverspend(), { tokens: 0, cost: 0, calls: 0 }, "settling below the estimate is not overspend");
    const next = tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 1, output_tokens: 1 });
    assert.equal(next.cost, 0.003);
    tracker.release(next);
  });

  it("restore clears exposure and reserved state", () => {
    const env = makeEnv({ budgets: { token_budget_total: 1000 } });
    const tracker = env.budget;
    const held = tracker.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 600, output_tokens: 600 });
    tracker.release(held);
    const restored = new BudgetTracker();
    restored.restore(tracker.snapshot(env.config));
    assert.deepEqual(restored.getExposure(), { tokens: 0, cost: 0 });
    assert.deepEqual(restored.getReserved(), { tokens: 0, cost: 0 });
  });
});

describe("Budget boundaries: conservative opt-in mode (no shrink, configured worst case)", () => {
  it("30-way cap-ignoring burst stays within the ceiling: exactly 5 funded calls, total <= limit", { timeout: 15000 }, async () => {
    for (const requestedOut of [SMALL_OUT, 5000]) {
      const env = makeEnv({
        handler: async () => {
          await sleep(5);
          // The provider ignores the wire cap and always emits its full
          // configured worst case (99 output tokens).
          return { text: "ok", usage: SMALL_USAGE };
        },
        budgets: { token_budget_total: 500 },
        tracker: new BudgetTracker({ conservative: true, worst_case_output_tokens: SMALL_OUT }),
      });

      const settled = await Promise.allSettled(
        Array.from({ length: 30 }, (_, i) =>
          exec(env, {
            agent: { agent_id: `sp_${i}`, tier: "specialist" },
            task_id: `t_${i}`,
            request: { ...textRequest("hi"), params: { max_tokens: requestedOut } },
          })
        )
      );
      assert.equal(countOk(settled), 5, `requestedOut=${requestedOut}: exactly five worst-case calls are funded`);
      assertAllFailuresBudgetExceeded(settled);
      const snap = env.budget.snapshot(env.config);
      assert.ok(snap.total_tokens <= 500, `requestedOut=${requestedOut}: cap-ignoring providers must not push totals past the ceiling`);
      assert.equal(snap.total_tokens, 500);
      assert.deepEqual(env.budget.getOverspend(), { tokens: 0, cost: 0, calls: 0 });
      assert.deepEqual(env.budget.getExposure(), { tokens: 0, cost: 0 });
      assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
      assert.equal(env.mock.calls.length, 5);
      for (const call of env.mock.calls) {
        assert.ok((call.req.params?.max_tokens ?? Infinity) <= SMALL_OUT, "the wire cap must clamp to the configured worst case");
      }
    }
  });

  it("conservative admission refuses to shrink even when the prompt fits (default mode still shrinks)", async () => {
    const env = makeEnv({
      budgets: { token_budget_total: 50 },
      tracker: new BudgetTracker({ conservative: true, worst_case_output_tokens: SMALL_OUT }),
    });
    await assert.rejects(() => exec(env), isBudgetExceeded);
    assert.equal(env.mock.calls.length, 0, "an unaffordable worst case must never reach the provider");
    assert.equal(env.budget.snapshot(env.config).total_tokens, 0);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });

    // Contrast: the default tracker keeps shrink-to-headroom admission.
    const dflt = makeEnv({ budgets: { token_budget_total: 50 } });
    const shrunk = dflt.budget.tryReserve(dflt.config, "m", "specialist", undefined, { input_tokens: 1, output_tokens: SMALL_OUT });
    assert.equal(shrunk.tokens, 50);
    assert.deepEqual(dflt.budget.getExposure(), { tokens: 50, cost: 0 });
    dflt.budget.release(shrunk);
  });

  it("conservative tool loop: every iteration reserves the full worst case and the loop stops within the ceiling", { timeout: 15000 }, async () => {
    const usages: Usage[] = [];
    const env = makeEnv({
      caps: { structured_output: "none", tool_calling: true },
      handler: async (req) => {
        const usage: Usage = { input_tokens: estimateRequestTokens(req), output_tokens: SMALL_OUT };
        usages.push(usage);
        return {
          text: "",
          tool_calls: [{ id: `t${usages.length}`, name: "lookup", input: { q: "x" } }],
          stop_reason: "tool_use",
          usage,
        };
      },
      budgets: { token_budget_total: 250 },
      tracker: new BudgetTracker({ conservative: true, worst_case_output_tokens: SMALL_OUT }),
    });

    await assert.rejects(
      () =>
        exec(env, {
          request: { ...textRequest("hi"), tools: LOOKUP_TOOLS, params: { max_tokens: SMALL_OUT } },
          callbacks: { toolExecutor: async () => ({ answer: 42 }) },
        }),
      isBudgetExceeded
    );

    assert.equal(env.mock.calls.length, 2, "two worst-case iterations fit; the third must be refused");
    const actualTotal = usages.reduce((sum, u) => sum + u.input_tokens + u.output_tokens, 0);
    const snap = env.budget.snapshot(env.config);
    assert.equal(snap.total_tokens, actualTotal);
    assert.ok(actualTotal <= 250, "cap-ignoring providers staying within the worst case never exceed the ceiling");
    assert.deepEqual(env.budget.getOverspend(), { tokens: 0, cost: 0, calls: 0 });
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
    for (const call of env.mock.calls) {
      assert.ok((call.req.params?.max_tokens ?? Infinity) <= SMALL_OUT);
    }
  });

  it("conservative repair: malformed output repairs within the worst case and no third call is funded", { timeout: 15000 }, async () => {
    const usages: Usage[] = [];
    const env = makeEnv({
      handler: async (req) => {
        const usage: Usage = { input_tokens: estimateRequestTokens(req), output_tokens: SMALL_OUT };
        usages.push(usage);
        return { text: "not json", usage };
      },
      budgets: { token_budget_total: 300 },
      tracker: new BudgetTracker({ conservative: true, worst_case_output_tokens: SMALL_OUT }),
    });

    await assert.rejects(
      () =>
        exec(env, {
          request: { ...textRequest("hi"), params: { max_tokens: SMALL_OUT }, response_format: { type: "json", schema: { type: "object" } } },
        }),
      (e: unknown) => e instanceof SwarmAdapterError && e.code === "output_malformed"
    );

    assert.equal(env.mock.calls.length, 2, "initial + one repair, never a third call");
    const actualTotal = usages.reduce((sum, u) => sum + u.input_tokens + u.output_tokens, 0);
    assert.equal(env.budget.snapshot(env.config).total_tokens, actualTotal);
    assert.ok(actualTotal <= 300);
    assert.deepEqual(env.budget.getOverspend(), { tokens: 0, cost: 0, calls: 0 });
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("constructor validation and default-mode compatibility", () => {
    assert.throws(() => new BudgetTracker({ conservative: true }), /worst_case_output_tokens/);
    assert.throws(() => new BudgetTracker({ conservative: true, worst_case_output_tokens: 0 }), /worst_case_output_tokens/);
    assert.throws(() => new BudgetTracker({ conservative: true, worst_case_output_tokens: -5 }), /worst_case_output_tokens/);
    assert.throws(() => new BudgetTracker({ conservative: true, worst_case_output_tokens: Number.NaN }), /worst_case_output_tokens/);
    assert.throws(() => new BudgetTracker({ conservative: true, worst_case_output_tokens: Number.POSITIVE_INFINITY }), /worst_case_output_tokens/);

    const env = makeEnv({ budgets: { token_budget_total: 10 } });
    const unit = new BudgetTracker({ conservative: true, worst_case_output_tokens: 1 });
    const r = unit.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 1, output_tokens: 1 });
    assert.equal(r.tokens, 2);
    unit.release(r);

    // Fractional worst cases round up to whole tokens.
    const frac = new BudgetTracker({ conservative: true, worst_case_output_tokens: 1.5 });
    const rf = frac.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 1, output_tokens: 1 });
    assert.equal(rf.tokens, 3);
    frac.release(rf);

    // The no-argument constructor keeps the existing shrink behavior.
    const dflt = new BudgetTracker();
    const rd = dflt.tryReserve(env.config, "m", "specialist", undefined, { input_tokens: 1, output_tokens: 99 });
    assert.equal(rd.tokens, 10);
    dflt.release(rd);
    assert.deepEqual(dflt.getExposure(), { tokens: 0, cost: 0 });
  });
});

describe("Prompt cache accounting", () => {
  const config = normalizeSwarmConfig({
    models: { m: { provider: "mock", model: "m1" }, tier: { provider: "mock", model: "m1", cost_tier: 1 } },
    budgets: { token_budget_total: 1_000_000, cost_ceiling: 100, cost_units: { m: { in: 10, out: 20, cached_in: 1 } } },
  } as unknown as Partial<SwarmConfig>);

  it("prices cached reads and writes, and keeps counting every token", () => {
    const budget = new BudgetTracker();
    const usage = { input_tokens: 1000, output_tokens: 100, cached_input_tokens: 800, cache_write_tokens: 100 };
    // 200 at 10, a quarter extra on the 100 written, 800 at 1, 100 out at 20.
    assert.equal(Number(budget.computeCost(config, "m", usage).toFixed(6)), 2 + 0.25 + 0.8 + 2);
    assert.equal(Number(budget.computeCost(config, "tier", usage).toFixed(6)), 0.225, "no cached rate, so no discount");
    budget.record(config, "m", "specialist", undefined, usage, false, false);
    const snap = budget.snapshot(config);
    assert.equal(snap.total_tokens, 1100);
    assert.equal(snap.by_alias.m.cached_input_tokens, 800);
    const restored = new BudgetTracker();
    restored.restore(snap);
    assert.deepEqual(restored.snapshot(config), snap);
  });

  it("refuses a cached rate that could pass the ceiling or earn credit", () => {
    const check = (cached_in: unknown) => () => budgetTrackerOptionsFromConfig({ cost_units: { m: { in: 1, out: 1, cached_in: cached_in as number } } });
    for (const bad of [-1, 2, Number.NaN, "0.1", null]) assert.throws(check(bad), /cached_in must be a number from 0 to its "in" rate/);
    for (const good of [0, 0.1, 1, undefined]) assert.doesNotThrow(check(good));
  });

  it("reserves the write surcharge, so storing the prompt can't pass the cost ceiling", () => {
    const budget = new BudgetTracker();
    const held = budget.tryReserve(config, "m", "specialist", undefined, { input_tokens: 4000, output_tokens: 1000, cache_write_tokens: 4000 });
    assert.equal(held.cost, 70);
    assert.equal(budget.affordableOutput(config, held, 4000), 1000);
    assert.throws(
      () => budget.tryReserve(config, "m", "specialist", undefined, { input_tokens: 2500, output_tokens: 1, cache_write_tokens: 2500 }),
      isBudgetExceeded
    );
  });

  it("adds up cached tokens over a tool loop and ignores impossible counts", async () => {
    const replies: Usage[] = [
      { input_tokens: 100, output_tokens: 5, cache_write_tokens: 100 },
      { input_tokens: 150, output_tokens: 5, cached_input_tokens: 9999, cache_write_tokens: Number.NaN },
    ];
    let call = 0;
    const env = makeEnv({
      caps: { tool_calling: true },
      handler: async () => {
        const usage = replies[call++];
        return call === 1 ? { text: "", tool_calls: [{ id: "1", name: "lookup", input: {} }], usage } : { text: "done", usage };
      },
    });
    let logged: Usage | undefined;
    await exec(env, {
      request: { ...textRequest("hi"), tools: LOOKUP_TOOLS, tool_choice: "auto" },
      callbacks: { toolExecutor: async () => "42", onLog: (entry) => (logged = entry.usage) },
    });
    assert.deepEqual(logged, { input_tokens: 250, output_tokens: 10, cached_input_tokens: 150, cache_write_tokens: 100 });
  });
});
