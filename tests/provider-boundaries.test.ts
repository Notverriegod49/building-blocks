import { ProviderPolicy } from "../src/adapters/policy.js";
/**
 * Provider-boundary hardening tests. Fully offline: HTTP-level providers run
 * against a stubbed global fetch (fake transport), host sampling against a fake
 * MCP bridge, and pipeline behavior against mock adapters. No live providers.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  AdapterRegistry,
  AnthropicAdapter,
  CONSERVATIVE_CAPABILITIES,
  GoogleAdapter,
  InheritAdapter,
  MockAdapter,
  OpenAiAdapter,
  OpenAiCompatibleAdapter,
  effectiveMaxOutputTokens,
  estimateOutputTokens,
  estimateRequestTokens,
  mapHttpError,
  type McpSamplingBridge,
} from "../src/adapters/index.js";
import { BudgetTracker, CallPipeline } from "../src/routing/pipeline.js";
import { DEFAULT_LIMITS, ModelRouter, normalizeSwarmConfig } from "../src/routing/router.js";
import { SwarmAdapterError } from "../src/types.js";
import type {
  CallContext,
  ModelEntry,
  NormalizedRequest,
  ProviderAdapter,
  SwarmConfig,
  Usage,
} from "../src/types.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const REAL_FETCH = globalThis.fetch;
const TEST_KEY = "sk-pbtest-0123456789abcdef0123456789";
const FAKE_BASE = "http://127.0.0.1:9/v1";
function fakePolicy(origin = new URL(FAKE_BASE).origin) {
  return new ProviderPolicy({}, ["PB_OPENAI_KEY", "PB_GOOGLE_KEY", "PB_ANTHROPIC_KEY"].map(env => ({ env, origin })));
}


// ~1601 estimated input tokens (system "s" + 6400 chars).
const BIG_TEXT = "x".repeat(6400);

function textRequest(text: string): NormalizedRequest {
  return { system: "s", messages: [{ role: "user", content: [{ type: "text", text }] }] };
}

function makeCtx(overrides: Partial<CallContext> = {}): CallContext {
  return {
    swarm_id: "sw_pb",
    agent_id: "a1",
    tier: "specialist",
    timeout_ms: 5000,
    abort: new AbortController().signal,
    trace_id: "tr_pb",
    ...overrides,
  };
}

interface Captured {
  url: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

type Responder = (url: string, init: RequestInit) => Promise<Response> | Response;

function stubFetch(responder: Responder): Captured[] {
  const captured: Captured[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    captured.push({
      url: String(url),
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return responder(String(url), init ?? {});
  }) as typeof fetch;
  return captured;
}

function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

const OPENAI_OK = {
  choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
  model: "gpt-test",
};
const ANTHROPIC_OK = {
  content: [{ type: "text", text: "ok" }],
  stop_reason: "end_turn",
  usage: { input_tokens: 10, output_tokens: 5 },
  model: "claude-test",
};
const GOOGLE_OK = {
  candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
};

function openaiEntry(overrides: Partial<ModelEntry> = {}): ModelEntry {
  return { provider: "openai", model: "gpt-test", api_key_env: "PB_OPENAI_KEY", base_url: FAKE_BASE, ...overrides };
}
function anthropicEntry(overrides: Partial<ModelEntry> = {}): ModelEntry {
  return { provider: "anthropic", model: "claude-test", api_key_env: "PB_ANTHROPIC_KEY", base_url: FAKE_BASE, ...overrides };
}
function googleEntry(overrides: Partial<ModelEntry> = {}): ModelEntry {
  return { provider: "google", model: "gemini-test", api_key_env: "PB_GOOGLE_KEY", base_url: FAKE_BASE, ...overrides };
}

interface PipeEnv {
  pipeline: CallPipeline;
  config: SwarmConfig;
  budget: BudgetTracker;
}

function makePipeEnv(opts: {
  adapters: ProviderAdapter[];
  models: Record<string, ModelEntry>;
  budgets?: SwarmConfig["budgets"];
  limits?: Partial<SwarmConfig["limits"]>;
  fallbacks?: Record<string, string[]>;
  privacy?: SwarmConfig["privacy"];
  retry?: SwarmConfig["retry"];
}): PipeEnv {
  const registry = new AdapterRegistry();
  for (const a of opts.adapters) registry.register(a);
  const router = new ModelRouter(registry);
  const pipeline = new CallPipeline(registry, router);
  const config = normalizeSwarmConfig({
    models: opts.models,
    model_bindings: { tiers: { specialist: Object.keys(opts.models)[0] } },
    budgets: opts.budgets,
    limits: opts.limits,
    fallbacks: opts.fallbacks,
    privacy: opts.privacy,
    retry: opts.retry,
    skip_validation_pings: true,
  });
  return { pipeline, config, budget: new BudgetTracker() };
}

function exec(env: PipeEnv, overrides: Partial<Parameters<CallPipeline["execute"]>[0]> = {}) {
  return env.pipeline.execute({
    swarm_id: "sw_pb",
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

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
  delete process.env.PB_OPENAI_KEY;
  delete process.env.PB_ANTHROPIC_KEY;
  delete process.env.PB_GOOGLE_KEY;
});

describe("Provider boundaries: explicit wire output caps (fake HTTP transport)", () => {
  it("openai clamps oversized entry params to the capability cap and always sends max_tokens", async () => {
    process.env.PB_OPENAI_KEY = TEST_KEY;
    const captured = stubFetch(() => jsonResponse(OPENAI_OK));
    const adapter = new OpenAiAdapter(fakePolicy());

    await adapter.complete(textRequest("hi"), openaiEntry({ params: { max_tokens: 100000 } }), makeCtx());
    assert.equal(captured[0].body.max_tokens, 16384);

    await adapter.complete(textRequest("hi"), openaiEntry(), makeCtx());
    assert.equal(captured[1].body.max_tokens, 16384, "unset params must not leave the provider default unbounded");

    await adapter.complete(
      { ...textRequest("hi"), params: { max_tokens: 500 } },
      openaiEntry({ params: { max_tokens: 100000 } }),
      makeCtx()
    );
    assert.equal(captured[2].body.max_tokens, 500);

    await adapter.complete(
      textRequest("hi"),
      openaiEntry({ params: { max_tokens: 100000 }, capabilities: { max_output_tokens: 1024 } }),
      makeCtx()
    );
    assert.equal(captured[3].body.max_tokens, 1024);
  });

  it("anthropic clamps max_tokens to the capability cap", async () => {
    process.env.PB_ANTHROPIC_KEY = TEST_KEY;
    const captured = stubFetch(() => jsonResponse(ANTHROPIC_OK));
    const adapter = new AnthropicAdapter(fakePolicy());

    await adapter.complete(textRequest("hi"), anthropicEntry({ params: { max_tokens: 100000 } }), makeCtx());
    assert.equal(captured[0].body.max_tokens, 8192);

    await adapter.complete(textRequest("hi"), anthropicEntry(), makeCtx());
    assert.equal(captured[1].body.max_tokens, 4096);

    await adapter.complete({ ...textRequest("hi"), params: { max_tokens: 100 } }, anthropicEntry(), makeCtx());
    assert.equal(captured[2].body.max_tokens, 100);
  });

  it("google always sends a clamped maxOutputTokens", async () => {
    process.env.PB_GOOGLE_KEY = TEST_KEY;
    const captured = stubFetch(() => jsonResponse(GOOGLE_OK));
    const adapter = new GoogleAdapter(fakePolicy());

    await adapter.complete(textRequest("hi"), googleEntry({ params: { max_tokens: 100000 } }), makeCtx());
    const gen0 = captured[0].body.generationConfig as Record<string, unknown>;
    assert.equal(gen0.maxOutputTokens, 8192);

    await adapter.complete(textRequest("hi"), googleEntry(), makeCtx());
    const gen1 = captured[1].body.generationConfig as Record<string, unknown>;
    assert.equal(gen1.maxOutputTokens, 8192, "unset params must not leave the provider default unbounded");
  });

  it("openai_compatible clamps to its conservative capability cap", async () => {
    const captured = stubFetch(() => jsonResponse(OPENAI_OK));
    const adapter = new OpenAiCompatibleAdapter();
    const entry: ModelEntry = { provider: "openai_compatible", model: "local", base_url: FAKE_BASE, params: { max_tokens: 99999 } };

    await adapter.complete(textRequest("hi"), entry, makeCtx());
    assert.equal(captured[0].body.max_tokens, 2048);

    await adapter.complete(textRequest("hi"), { ...entry, params: {} }, makeCtx());
    assert.equal(captured[1].body.max_tokens, 2048);
  });

  it("inherit sends a clamped maxTokens to the sampling bridge", async () => {
    const seen: number[] = [];
    const bridge: McpSamplingBridge = {
      supportsSampling: () => true,
      createMessage: async (params) => {
        seen.push(params.maxTokens);
        return { role: "assistant", content: { type: "text", text: "ok" }, model: "host-model", stopReason: "endTurn" };
      },
    };
    const adapter = new InheritAdapter(bridge);
    const entry: ModelEntry = { provider: "inherit", params: { max_tokens: 99999 } };

    await adapter.complete(textRequest("hi"), entry, makeCtx());
    assert.equal(seen[0], 4096);

    await adapter.complete({ ...textRequest("hi"), params: { max_tokens: 100 } }, entry, makeCtx());
    assert.equal(seen[1], 100);
  });

  it("effectiveMaxOutputTokens falls back to the capability cap for invalid requests", () => {
    const caps = { ...CONSERVATIVE_CAPABILITIES, max_output_tokens: 2048 };
    const entry: ModelEntry = { provider: "mock" };
    assert.equal(effectiveMaxOutputTokens(textRequest("hi"), entry, caps, 4096), 2048);
    assert.equal(
      effectiveMaxOutputTokens({ ...textRequest("hi"), params: { max_tokens: 0 } }, entry, caps, 4096),
      2048
    );
    assert.equal(
      effectiveMaxOutputTokens({ ...textRequest("hi"), params: { max_tokens: Number.NaN } }, entry, caps, 4096),
      2048
    );
  });
});

describe("Provider boundaries: reservation-derived caps through the pipeline", () => {
  it("a shrunk token reservation clamps the wire max_tokens (openai fake transport)", async () => {
    process.env.PB_OPENAI_KEY = TEST_KEY;
    const request = textRequest(BIG_TEXT);
    const estIn = estimateRequestTokens(request);
    const captured = stubFetch(() =>
      jsonResponse({ ...OPENAI_OK, usage: { prompt_tokens: 1600, completion_tokens: 300 } })
    );
    const env = makePipeEnv({
      adapters: [new OpenAiAdapter(fakePolicy())],
      models: { m: openaiEntry({ params: { max_tokens: 16000 } }) },
      budgets: { token_budget_total: 2000 },
    });

    await exec(env, { request });
    const sent = captured[0].body.max_tokens as number;
    assert.equal(sent, 2000 - estIn, "wire cap must equal the reservation's output headroom");
    assert.ok(sent < 16000);
    assert.equal(env.budget.snapshot(env.config).total_tokens, 1900);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("cost headroom also clamps the wire cap when it is tighter than token headroom", async () => {
    process.env.PB_OPENAI_KEY = TEST_KEY;
    const request = textRequest(BIG_TEXT);
    const estIn = estimateRequestTokens(request);
    const captured = stubFetch(() =>
      jsonResponse({ ...OPENAI_OK, usage: { prompt_tokens: 1600, completion_tokens: 300 } })
    );
    const env = makePipeEnv({
      adapters: [new OpenAiAdapter(fakePolicy())],
      models: { m: openaiEntry({ params: { max_tokens: 16000 } }) },
      budgets: { cost_ceiling: 2.5, cost_units: { m: { in: 1, out: 2 } } },
    });

    await exec(env, { request });
    const inputCost = estIn / 1000;
    const expected = Math.floor(((2.5 - inputCost) / 2) * 1000);
    assert.equal(captured[0].body.max_tokens, expected);
  });

  it("refuses a call whose reservation affords zero output tokens, without contacting the provider", async () => {
    const request = textRequest(BIG_TEXT);
    const estIn = estimateRequestTokens(request);
    const mock = new MockAdapter("mock", async () => ({ text: "ok", usage: { input_tokens: 10, output_tokens: 5 } }));
    const env = makePipeEnv({
      adapters: [mock],
      models: { m: { provider: "mock", model: "m1" } },
      budgets: { token_budget_total: estIn },
    });

    await assert.rejects(() => exec(env, { request }), isBudgetExceeded);
    assert.equal(mock.calls.length, 0);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
    assert.equal(env.budget.snapshot(env.config).total_tokens, 0);
  });

  it("clamps every tool-loop iteration to that iteration's reservation", async () => {
    const seenCaps: number[] = [];
    let calls = 0;
    const mock = new MockAdapter(
      "mock",
      async (req) => {
        calls += 1;
        seenCaps.push(req.params?.max_tokens ?? Number.POSITIVE_INFINITY);
        if (calls === 1) {
          return { text: "", tool_calls: [{ id: "t1", name: "lookup", input: { q: "x" } }], stop_reason: "tool_use", usage: { input_tokens: 800, output_tokens: 100 } };
        }
        return { text: "done", usage: { input_tokens: 900, output_tokens: 100 } };
      },
      { structured_output: "none", tool_calling: true }
    );
    const env = makePipeEnv({
      adapters: [mock],
      models: { m: { provider: "mock", model: "m1" } },
      // After the first call settles 900 tokens, only 300 remain: the second
      // iteration's reservation shrinks and its wire cap must shrink with it.
      budgets: { token_budget_total: 1200 },
    });

    await exec(env, {
      request: { ...textRequest("hi"), tools: [{ name: "lookup", description: "lookup", input_schema: { type: "object" } }] },
      callbacks: { toolExecutor: async () => ({ answer: 42 }) },
    });

    assert.equal(calls, 2);
    assert.ok(seenCaps[1] <= 300, `second iteration cap ${seenCaps[1]} exceeded remaining headroom`);
    assert.equal(env.budget.snapshot(env.config).total_tokens, 1900);
  });
});

describe("Provider boundaries: overspend visibility", () => {
  it("emits budget_overspend and accumulates getOverspend when actual usage exceeds a shrunk reservation", async () => {
    const mock = new MockAdapter("mock", async () => ({ text: "ok", usage: { input_tokens: 4800, output_tokens: 400 } }));
    const env = makePipeEnv({
      adapters: [mock],
      models: { m: { provider: "mock", model: "m1" } },
      budgets: { token_budget_total: 5000 },
    });

    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    await exec(env, {
      request: textRequest(BIG_TEXT),
      callbacks: { onEvent: (type, payload) => events.push({ type, payload }) },
    });

    const overspend = events.filter((e) => e.type === "budget_overspend");
    assert.equal(overspend.length, 1);
    assert.equal(overspend[0].payload.reserved_tokens, 5000);
    assert.equal(overspend[0].payload.actual_tokens, 5200);
    assert.equal(overspend[0].payload.overshoot_tokens, 200);
    assert.deepEqual(env.budget.getOverspend(), { tokens: 200, cost: 0, calls: 1 });
    assert.equal(env.budget.snapshot(env.config).total_tokens, 5200);

    // Recovery resets diagnostics (snapshots carry committed usage only).
    const restored = new BudgetTracker();
    restored.restore(env.budget.snapshot(env.config));
    assert.deepEqual(restored.getOverspend(), { tokens: 0, cost: 0, calls: 0 });
  });

  it("tracks cost overshoot independently of token overshoot", async () => {
    const mock = new MockAdapter("mock", async () => ({ text: "ok", usage: { input_tokens: 1600, output_tokens: 900 } }));
    const env = makePipeEnv({
      adapters: [mock],
      models: { m: { provider: "mock", model: "m1" } },
      budgets: { cost_ceiling: 3, cost_units: { m: { in: 1, out: 2 } } },
    });

    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    await exec(env, {
      request: textRequest(BIG_TEXT),
      callbacks: { onEvent: (type, payload) => events.push({ type, payload }) },
    });

    // Actual cost 1.6 + 1.8 = 3.4 > reserved 3.0; tokens 2500 fit the reservation.
    const overspend = events.filter((e) => e.type === "budget_overspend");
    assert.equal(overspend.length, 1);
    assert.equal(overspend[0].payload.overshoot_tokens, 0);
    assert.equal(overspend[0].payload.overshoot_cost, 0.4);
    assert.deepEqual(env.budget.getOverspend(), { tokens: 0, cost: 0.4, calls: 1 });
  });
});

describe("Provider boundaries: cross-swarm limit isolation on a shared pipeline", () => {
  it("two swarms with different provider caps each enforce their own (no first-use collision)", async () => {
    const peaks: Record<string, number> = { a: 0, b: 0 };
    const active: Record<string, number> = { a: 0, b: 0 };
    const mock = new MockAdapter("mock", async (_req, _entry, ctx: CallContext) => {
      const key = ctx.swarm_id === "sw_a" ? "a" : "b";
      active[key] += 1;
      peaks[key] = Math.max(peaks[key], active[key]);
      await sleep(10);
      active[key] -= 1;
      return { text: "ok", usage: { input_tokens: 10, output_tokens: 5 } };
    });
    const registry = new AdapterRegistry();
    registry.register(mock);
    const router = new ModelRouter(registry);
    const pipeline = new CallPipeline(registry, router); // one shared pipeline, as in the coordinator
    const configA = normalizeSwarmConfig({
      models: { m: { provider: "mock", model: "m1" } },
      model_bindings: { tiers: { specialist: "m" } },
      budgets: { per_provider: { mock: { max_concurrent: 1 } } },
      skip_validation_pings: true,
    });
    const configB = normalizeSwarmConfig({
      models: { m: { provider: "mock", model: "m1" } },
      model_bindings: { tiers: { specialist: "m" } },
      budgets: { per_provider: { mock: { max_concurrent: 3 } } },
      skip_validation_pings: true,
    });
    const budgetA = new BudgetTracker();
    const budgetB = new BudgetTracker();

    await Promise.all([
      ...Array.from({ length: 6 }, (_, i) =>
        pipeline.execute({
          swarm_id: "sw_a", config: configA, limits: DEFAULT_LIMITS, budget: budgetA,
          agent: { agent_id: `a_${i}`, tier: "specialist" }, request: textRequest("hi"),
        })
      ),
      ...Array.from({ length: 6 }, (_, i) =>
        pipeline.execute({
          swarm_id: "sw_b", config: configB, limits: DEFAULT_LIMITS, budget: budgetB,
          agent: { agent_id: `b_${i}`, tier: "specialist" }, request: textRequest("hi"),
        })
      ),
    ]);

    assert.equal(peaks.a, 1, "swarm A's cap of 1 must hold even though swarm B allows 3");
    assert.equal(peaks.b, 3, "swarm B's cap of 3 must not be pinned to swarm A's 1");
  });

  it("the same alias with different model caps in two swarms does not collide", async () => {
    const peaks: Record<string, number> = { a: 0, b: 0 };
    const active: Record<string, number> = { a: 0, b: 0 };
    const mock = new MockAdapter("mock", async (_req, _entry, ctx: CallContext) => {
      const key = ctx.swarm_id === "sw_a" ? "a" : "b";
      active[key] += 1;
      peaks[key] = Math.max(peaks[key], active[key]);
      await sleep(10);
      active[key] -= 1;
      return { text: "ok", usage: { input_tokens: 10, output_tokens: 5 } };
    });
    const registry = new AdapterRegistry();
    registry.register(mock);
    const pipeline = new CallPipeline(registry, new ModelRouter(registry));
    const mk = (cap: number) =>
      normalizeSwarmConfig({
        models: { m: { provider: "mock", model: "m1", limits: { max_concurrent: cap } } },
        model_bindings: { tiers: { specialist: "m" } },
        skip_validation_pings: true,
      });
    const configA = mk(1);
    const configB = mk(2);
    const budgetA = new BudgetTracker();
    const budgetB = new BudgetTracker();

    await Promise.all([
      ...Array.from({ length: 5 }, (_, i) =>
        pipeline.execute({
          swarm_id: "sw_a", config: configA, limits: DEFAULT_LIMITS, budget: budgetA,
          agent: { agent_id: `a_${i}`, tier: "specialist" }, request: textRequest("hi"),
        })
      ),
      ...Array.from({ length: 5 }, (_, i) =>
        pipeline.execute({
          swarm_id: "sw_b", config: configB, limits: DEFAULT_LIMITS, budget: budgetB,
          agent: { agent_id: `b_${i}`, tier: "specialist" }, request: textRequest("hi"),
        })
      ),
    ]);

    assert.equal(peaks.a, 1);
    assert.equal(peaks.b, 2);
  });
});

describe("Provider boundaries: usage omissions and overhead", () => {
  it("tool-only responses with omitted usage estimate output from tool arguments, not zero", async () => {
    const toolOnly: ProviderAdapter = {
      id: "toolonly",
      validate: async () => ({ ok: true }),
      capabilities: () => ({ ...CONSERVATIVE_CAPABILITIES, tool_calling: true, structured_output: "none" }),
      complete: async () => ({
        text: "",
        tool_calls: [{ id: "t1", name: "lookup", input: { q: "x".repeat(400) } }],
        stop_reason: "tool_use",
        usage: undefined as unknown as Usage,
        model_used: "x",
        alias: "m",
        provider: "toolonly",
        latency_ms: 1,
      }),
      mapError: (e) => mapHttpError(e),
    };
    const env = makePipeEnv({ adapters: [toolOnly], models: { m: { provider: "toolonly", model: "x" } } });

    const events: string[] = [];
    const logs: Usage[] = [];
    const res = await exec(env, {
      callbacks: { onEvent: (t) => events.push(t), onLog: (e) => logs.push(e.usage) },
    });

    assert.equal(res.response.tool_calls.length, 1);
    assert.ok(events.includes("usage_estimated"));
    assert.equal(logs[0].estimated, true);
    assert.ok(logs[0].output_tokens > 0, "tool-call payload must not account as zero output");
  });

  it("google includes thoughtsTokenCount in output usage", async () => {
    process.env.PB_GOOGLE_KEY = TEST_KEY;
    stubFetch(() =>
      jsonResponse({
        ...GOOGLE_OK,
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 25 },
      })
    );
    const res = await new GoogleAdapter(fakePolicy()).complete(textRequest("hi"), googleEntry(), makeCtx());
    assert.equal(res.usage.input_tokens, 100);
    assert.equal(res.usage.output_tokens, 75);
  });

  it("request estimates include tool and schema overhead; tight budgets reject accordingly", async () => {
    const base = textRequest("hi");
    const withOverhead: NormalizedRequest = {
      ...base,
      tools: [{ name: "t", description: "d".repeat(400), input_schema: { type: "object", properties: { x: { type: "string", description: "y".repeat(400) } } } }],
      response_format: { type: "json", schema: { type: "object", properties: { z: { type: "string", description: "w".repeat(400) } } } },
    };
    assert.ok(estimateRequestTokens(withOverhead) > estimateRequestTokens(base) + 200);

    const mock = new MockAdapter("mock", async () => ({ text: "ok", usage: { input_tokens: 10, output_tokens: 5 } }));
    const env = makePipeEnv({
      adapters: [mock],
      models: { m: { provider: "mock", model: "m1" } },
      budgets: { token_budget_total: estimateRequestTokens(base) },
    });
    await assert.rejects(() => exec(env, { request: withOverhead }), isBudgetExceeded);
    assert.equal(mock.calls.length, 0);
  });

  it("estimateOutputTokens accounts tool arguments and returns zero for empty output", () => {
    assert.equal(estimateOutputTokens("", []), 0);
    assert.ok(estimateOutputTokens("", [{ id: "t", name: "lookup", input: { q: "x".repeat(400) } }]) > 90);
    assert.ok(estimateOutputTokens("hello", []) >= 1);
  });
});

describe("Provider boundaries: cancellation and timeouts", () => {
  it("aborting an in-flight HTTP call releases the reservation and the slot", async () => {
    process.env.PB_OPENAI_KEY = TEST_KEY;
    let mode: "hang" | "ok" = "hang";
    stubFetch((_url, init) => {
      if (mode === "ok") return jsonResponse(OPENAI_OK);
      return new Promise<Response>((_resolve, reject) => {
        const sig = init.signal!;
        if (sig.aborted) return reject(sig.reason ?? new Error("Aborted"));
        sig.addEventListener("abort", () => reject(sig.reason ?? new Error("Aborted")), { once: true });
      });
    });
    const env = makePipeEnv({ adapters: [new OpenAiAdapter(fakePolicy())], models: { m: openaiEntry() } });

    const controller = new AbortController();
    const inflight = exec(env, { abort: controller.signal });
    setTimeout(() => controller.abort(), 10);
    await assert.rejects(() => inflight, /abort/i);
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
    assert.equal(env.budget.snapshot(env.config).total_tokens, 0);

    mode = "ok";
    const after = await exec(env, { agent: { agent_id: "a2", tier: "specialist" } });
    assert.equal(after.response.text, "ok");
  });

  it("abort during retry backoff stops further attempts and leaks no reservation", async () => {
    let calls = 0;
    const mock = new MockAdapter("mock", async () => {
      calls += 1;
      throw new SwarmAdapterError({ code: "timeout", message: "timed out", retryable: true });
    });
    const env = makePipeEnv({
      adapters: [mock],
      models: { m: { provider: "mock", model: "m1" } },
      retry: { max_attempts_per_model: 3, backoff_ms: [80, 80] },
    });

    const controller = new AbortController();
    const running = exec(env, { abort: controller.signal });
    setTimeout(() => controller.abort(), 15);
    await assert.rejects(() => running, /abort/i);
    assert.equal(calls, 1, "no retry may start after cancellation");
    assert.deepEqual(env.budget.getReserved(), { tokens: 0, cost: 0 });
  });

  it("a non-finite timeout_ms does not cause an immediate spurious timeout", async () => {
    process.env.PB_OPENAI_KEY = TEST_KEY;
    stubFetch(async () => {
      await sleep(30);
      return jsonResponse(OPENAI_OK);
    });
    const res = await new OpenAiAdapter(fakePolicy()).complete(textRequest("hi"), openaiEntry(), makeCtx({ timeout_ms: Number.NaN }));
    assert.equal(res.text, "ok");
  });

  it("a real timeout still fires and normalizes to retryable timeout", async () => {
    process.env.PB_OPENAI_KEY = TEST_KEY;
    stubFetch(
      (_url, init) =>
        new Promise<Response>((resolve, reject) => {
          const t = setTimeout(() => resolve(jsonResponse(OPENAI_OK)), 300);
          t.unref?.();
          init.signal?.addEventListener("abort", () => reject(init.signal!.reason ?? new Error("Aborted")), { once: true });
        })
    );
    await assert.rejects(
      () => new OpenAiAdapter(fakePolicy()).complete(textRequest("hi"), openaiEntry(), makeCtx({ timeout_ms: 50 })),
      (e: unknown) => e instanceof SwarmAdapterError && e.code === "timeout" && e.retryable === true
    );
  });
});

describe("Provider boundaries: error normalization and privacy across fallback", () => {
  it("normalizes HTTP status classes (429/401/400-context/503) with retry-after", async () => {
    process.env.PB_OPENAI_KEY = TEST_KEY;
    const adapter = new OpenAiAdapter(fakePolicy());

    stubFetch(() => jsonResponse({ error: { message: "slow down" } }, 429, { "retry-after": "2" }));
    await assert.rejects(
      () => adapter.complete(textRequest("hi"), openaiEntry(), makeCtx()),
      (e: unknown) => {
        assert.ok(e instanceof SwarmAdapterError);
        assert.equal(e.code, "rate_limit");
        assert.equal(e.retry_after_ms, 2000);
        assert.equal(e.retryable, true);
        return true;
      }
    );

    stubFetch(() => jsonResponse({ error: { message: `Incorrect API key provided: ${TEST_KEY}` } }, 401));
    await assert.rejects(
      () => adapter.complete(textRequest("hi"), openaiEntry(), makeCtx()),
      (e: unknown) => {
        assert.ok(e instanceof SwarmAdapterError);
        assert.equal(e.code, "auth_error");
        assert.ok(!e.message.includes(TEST_KEY), "API key must be redacted from normalized errors");
        return true;
      }
    );

    stubFetch(() => jsonResponse({ error: { message: "maximum context length exceeded" } }, 400));
    await assert.rejects(
      () => adapter.complete(textRequest("hi"), openaiEntry(), makeCtx()),
      (e: unknown) => e instanceof SwarmAdapterError && e.code === "context_exceeded"
    );

    stubFetch(() => jsonResponse({ error: { message: "upstream unavailable" } }, 503));
    await assert.rejects(
      () => adapter.complete(textRequest("hi"), openaiEntry(), makeCtx()),
      (e: unknown) => e instanceof SwarmAdapterError && e.code === "server_error" && e.retryable === true
    );
  });

  it("transport connection failures normalize to retryable server_error", async () => {
    process.env.PB_OPENAI_KEY = TEST_KEY;
    stubFetch(() => Promise.reject(new TypeError("fetch failed")));
    await assert.rejects(
      () => new OpenAiAdapter(fakePolicy()).complete(textRequest("hi"), openaiEntry(), makeCtx()),
      (e: unknown) => e instanceof SwarmAdapterError && e.code === "server_error" && e.retryable === true
    );
  });

  it("safety-blocked completions normalize to content_filtered and never fall back or repair", async () => {
    process.env.PB_OPENAI_KEY = TEST_KEY;
    process.env.PB_ANTHROPIC_KEY = TEST_KEY;
    process.env.PB_GOOGLE_KEY = TEST_KEY;

    stubFetch(() => jsonResponse({ choices: [{ message: { content: "" }, finish_reason: "content_filter" }], model: "x" }));
    await assert.rejects(
      () => new OpenAiAdapter(fakePolicy()).complete(textRequest("hi"), openaiEntry(), makeCtx()),
      (e: unknown) => e instanceof SwarmAdapterError && e.code === "content_filtered" && e.retryable === false
    );

    stubFetch(() => jsonResponse({ content: [], stop_reason: "refusal", model: "x" }));
    await assert.rejects(
      () => new AnthropicAdapter(fakePolicy()).complete(textRequest("hi"), anthropicEntry(), makeCtx()),
      (e: unknown) => e instanceof SwarmAdapterError && e.code === "content_filtered"
    );

    stubFetch(() => jsonResponse({ candidates: [{ content: { parts: [] }, finishReason: "SAFETY" }] }));
    await assert.rejects(
      () => new GoogleAdapter(fakePolicy()).complete(textRequest("hi"), googleEntry(), makeCtx()),
      (e: unknown) => e instanceof SwarmAdapterError && e.code === "content_filtered"
    );

    // Through the pipeline: a configured fallback must NOT receive the blocked content.
    stubFetch(() => jsonResponse({ choices: [{ message: { content: "" }, finish_reason: "content_filter" }], model: "x" }));
    const cheap = new MockAdapter("cheap", async () => ({ text: "ok", usage: { input_tokens: 10, output_tokens: 5 } }));
    const env = makePipeEnv({
      adapters: [new OpenAiAdapter(fakePolicy()), cheap],
      models: { blocked: openaiEntry(), cheap: { provider: "cheap", model: "c" } },
      fallbacks: { blocked: ["cheap"] },
    });
    await assert.rejects(
      () => exec(env),
      (e: unknown) => e instanceof SwarmAdapterError && e.code === "content_filtered"
    );
    assert.equal(cheap.calls.length, 0);
  });

  it("private tasks fall back only to private-tagged models; untagged providers are never contacted and errors stay redacted", async () => {
    process.env.PB_OPENAI_KEY = TEST_KEY;
    stubFetch(() => jsonResponse({ error: { message: `Incorrect API key provided: ${TEST_KEY}` } }, 401));
    const untagged = new MockAdapter("untagged", async () => ({ text: "ok", usage: { input_tokens: 10, output_tokens: 5 } }));
    const local = new MockAdapter("mock", async () => ({ text: "ok", usage: { input_tokens: 100, output_tokens: 50 } }));
    const env = makePipeEnv({
      adapters: [new OpenAiAdapter(fakePolicy()), untagged, local],
      models: {
        cloud: openaiEntry({ tags: ["private"] }),
        untagged: { provider: "untagged", model: "u", tags: ["general"] },
        local: { provider: "mock", model: "l", tags: ["private"] },
      },
      fallbacks: { cloud: ["untagged", "local"] },
      privacy: { default_private: true },
    });

    const logs: Array<{ error: { message: string } | null }> = [];
    const fallbacks: Array<{ from: string; to: string; reason: string }> = [];
    const res = await exec(env, {
      callbacks: {
        onLog: (e) => logs.push({ error: e.error }),
        onFallback: (info) => fallbacks.push(info),
      },
    });

    assert.equal(res.produced_by.alias, "local");
    assert.equal(res.produced_by.fallback_from, "cloud");
    assert.equal(untagged.calls.length, 0, "private content must never reach an untagged provider");
    assert.equal(local.calls.length, 1);
    assert.equal(fallbacks[0].reason, "auth_error");
    const errLog = logs.find((l) => l.error !== null);
    assert.ok(errLog?.error);
    assert.ok(!errLog.error.message.includes(TEST_KEY), "fallback error logs must redact the primary provider's key");
    assert.equal(env.budget.snapshot(env.config).by_alias.local.fallbacks, 1);
  });
});
