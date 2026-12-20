/**
 * Opt-in guard cancellation integrated over REAL in-memory MCP (offline,
 * MockAdapter only, no live providers). Complements tests/guard-cancellation.test.ts
 * (direct AutonomyCallGuard) by proving the server wiring end to end:
 *
 * - swarm_run_autonomous passes the MCP handler's extra.signal to the autonomy
 *   admission guard: cancelling the request (notifications/cancelled) rejects
 *   queued and future admissions, the run unwinds WITHOUT a delivery, and the
 *   cancelled dispatches never reach the provider.
 * - Cancellation is admission-only: a provider call already admitted when the
 *   abort lands runs to completion (its pipeline abort signal is never aborted)
 *   and releases its slot; the late completion never produces a delivery.
 * - The queue wait is bounded by default with the swarm's existing task timeout
 *   (limits.timeout_seconds_per_task): a queued admission times out with that
 *   exact bound even without any cancellation.
 * - A healthy queue wait under the bound still delivers, with the real
 *   concurrency cap enforced across tiers.
 * - Guard-level regressions for the new run-wide constructor defaults: they
 *   apply when per-call options are omitted, per-call options override them,
 *   and a guard without defaults keeps the legacy unbounded behavior.
 *
 * Barriers are deterministic: the first specialist mock call signals that the
 * holder holds the only slot and the second dispatch is queued (both
 * dispatchWave admissions start in the same tick), and a test-controlled gate
 * promise holds the running call until the test releases it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { MockAdapter, type MockHandler } from "../src/adapters/mock.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { AutonomyCallGuard, getAutonomyState } from "../src/swarm/autonomy-runtime.js";
import type { CallContext, NormalizedRequest, RoleProfile, SwarmRecord } from "../src/types.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

const REQUEST = "bb-guard-mcp probe mission for admission cancellation";

/** One team, two specialists: with max_concurrent_specialists=1 the second
 *  dispatch queues behind the first while both start in the same tick. */
const probeProfile: RoleProfile = {
  profile_id: "bb_guard_probe",
  domain: "Guard Probe",
  description: "Minimal two-specialist profile for MCP admission cancellation tests.",
  keywords: ["bb_guard_probe"],
  orchestrator_title: "Probe Orchestrator",
  orchestrator_persona: "Coordinates a single probe team.",
  team_templates: [
    {
      team_id: "alpha",
      name: "Alpha",
      lead_title: "Alpha Lead",
      lead_persona: "Leads the probe team.",
      mandate: "Produce probe artifacts.",
      specialists: [
        { role_id: "worker_a", title: "Worker A", persona: "Produces probe artifacts.", skills: ["testing"], typical_tasks: ["produce artifact"], outputs: ["artifact"], default_count: 1 },
        { role_id: "worker_b", title: "Worker B", persona: "Produces probe artifacts.", skills: ["testing"], typical_tasks: ["produce artifact"], outputs: ["artifact"], default_count: 1 },
      ],
      produces: ["artifact"],
      consumes: [],
      optional: false,
      scale_rule: "2 workers",
    },
  ],
  cross_cutting_teams: [],
  integration_order: ["alpha"],
  acceptance_gates: [{ gate_id: "gate_probe", owner: "orchestrator", criteria: ["All artifacts accepted"] }],
  min_staffing: {
    S: { min_teams: 1, min_specialists: 2 },
    M: { min_teams: 1, min_specialists: 2 },
    L: { min_teams: 1, min_specialists: 2 },
    XL: { min_teams: 1, min_specialists: 2 },
  },
};

function decisionMarker(req: NormalizedRequest): string {
  const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
  const text = lastUser && lastUser.content[0]?.type === "text" ? lastUser.content[0].text : "";
  const match = text.match(/# DECISION REQUEST: (\w+)/);
  return match ? match[1] : "";
}

function parseContext(req: NormalizedRequest): Record<string, unknown> {
  const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
  const text = lastUser && lastUser.content[0]?.type === "text" ? lastUser.content[0].text : "";
  const idx = text.indexOf("# CONTEXT (JSON)\n");
  assert.ok(idx !== -1, "decision prompt must carry a JSON context block");
  return JSON.parse(text.slice(idx + "# CONTEXT (JSON)\n".length)) as Record<string, unknown>;
}

interface ProbeState {
  swarmId?: string;
  specialistCalls: number;
  /** ctx.abort.aborted sampled AFTER the gate, i.e. at provider completion. */
  specialistAborts: boolean[];
  gate: Promise<void>;
  resolveGate: () => void;
}

function makeState(): ProbeState {
  let resolveGate!: () => void;
  const gate = new Promise<void>((r) => (resolveGate = r));
  return { specialistCalls: 0, specialistAborts: [], gate, resolveGate };
}

/** Tier-aware provider: valid decisions everywhere; specialist calls hold on a
 *  test-controlled gate so admission queueing/cancellation is deterministic. */
function probeHandler(state: ProbeState): MockHandler {
  return async (req, _entry, ctx: CallContext) => {
    state.swarmId ??= ctx.swarm_id;
    if (ctx.tier === "specialist") {
      state.specialistCalls += 1;
      await state.gate;
      state.specialistAborts.push(ctx.abort.aborted);
      const envelope = {
        status: "complete",
        deliverable: { ok: true },
        assumptions: [],
        needs: [],
        self_check: { passed: true, notes: "ok" },
      };
      return { text: JSON.stringify(envelope), json: envelope };
    }
    if (ctx.tier === "orchestrator") {
      if (decisionMarker(req) === "PLAN") {
        return { json: { action: "approve_suggested", rationale: "Probe plan approved." } };
      }
      const context = parseContext(req);
      const gates = (context.gates as Array<{ gate_id: string }>) ?? [];
      return {
        json: {
          action: "deliver",
          gate_results: gates.map((g) => ({ gate_id: g.gate_id, passed: true, notes: "Evidence verified." })),
          summary: "Probe delivered.",
          rationale: "All tasks accepted.",
        },
      };
    }
    const context = parseContext(req);
    if (decisionMarker(req) === "REVIEW") {
      return { json: { verdict: "accept", feedback: [], rationale: "Meets criteria." } };
    }
    if (Number(context.round ?? 1) > 1 || context.blocked_tasks !== undefined) {
      return { json: { action: "complete", rationale: "No remaining work." } };
    }
    const specialists = (context.specialists as Array<{ agent_id: string; role_id: string }>) ?? [];
    const tasks = specialists.map((s) => ({
      specialist_role: s.role_id,
      agent_id: s.agent_id,
      objective: `Produce ${s.role_id} probe artifact`,
      output_spec: "JSON artifact",
      acceptance: ["Artifact present"],
    }));
    return { json: { action: "dispatch_tasks", tasks, rationale: "One task per specialist." } };
  };
}

async function makeEnv(state: ProbeState) {
  const { registry } = createDefaultAdapterRegistry();
  const mock = new MockAdapter("mock", probeHandler(state));
  registry.register(mock);
  const { server, coordinator } = createBuildingBlocksServer({ adapters: registry });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "guard-mcp-test", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  coordinator.profiles.register(probeProfile);
  return { client, server, coordinator, mock };
}

async function closeEnv(env: { client: Client; server: { close: () => Promise<void> } }) {
  await env.client.close();
  await env.server.close();
}

function runArgs(limits?: Record<string, unknown>) {
  return {
    request: REQUEST,
    profile_hint: "bb_guard_probe",
    complexity: "S",
    models: { "mock-fast": { provider: "mock", model: "mock-fast", cost_tier: 1, tags: ["general"] } },
    model_bindings: { tiers: { orchestrator: "mock-fast", team_lead: "mock-fast", specialist: "mock-fast" } },
    skip_validation_pings: true,
    ...(limits ? { limits } : {}),
  };
}

function toolJson(res: { content: unknown; isError?: boolean }): Record<string, unknown> {
  assert.ok(!res.isError, `tool failed: ${JSON.stringify(res.content)}`);
  const content = res.content as Array<{ text: string }>;
  return JSON.parse(content[0].text) as Record<string, unknown>;
}

describe("swarm_run_autonomous over MCP: extra.signal admission cancellation", () => {
  it("cancelling the request rejects queued admissions, never delivers, and never aborts the running call", { timeout: 20000 }, async () => {
    const state = makeState();
    const env = await makeEnv(state);
    const dir = mkdtempSync(join(tmpdir(), "cancel-usage-"));
    const previous = process.env.BUILDING_BLOCKS_CHECKPOINT_DIR;
    process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = dir;
    try {
      const controller = new AbortController();
      const call = env.client.callTool(
        { name: "swarm_run_autonomous", arguments: { ...runArgs({ max_concurrent_specialists: 1 }), checkpoint_path: "cancel.json" } },
        undefined,
        { signal: controller.signal }
      );
      const rejected = assert.rejects(call, /abort|cancel/i);

      // Deterministic barrier: the first specialist call holds the only slot
      // (cap 1) and the second dispatch is queued behind it.
      await waitFor(() => state.specialistCalls >= 1);
      const sw = env.coordinator.getSwarm(state.swarmId!);
      assert.equal(state.specialistCalls, 1);

      controller.abort(); // client sends notifications/cancelled -> server aborts extra.signal
      await rejected;

      // The run unwinds while the holder is STILL running: the queued dispatch
      // and the integration reasoning call are refused at admission.
      await waitFor(() => sw.phase === "TERMINATED" && Boolean(sw.final));
      const autonomy = getAutonomyState(sw)!;
      assert.equal(autonomy.status, "failed", "a cancelled run must not report success");
      assert.equal(sw.final!.status, "partial_terminated", "cancellation must never produce a delivery");
      assert.ok(
        autonomy.escalations.some((e) => /Aborted while waiting for an autonomous call slot/.test(e.reason)),
        `queued admission must be rejected by the signal: ${JSON.stringify(autonomy.escalations)}`
      );
      assert.ok(
        !autonomy.escalations.some((e) => /Timed out/.test(e.reason)),
        "the rejection must come from the signal, not the (default 120s) queue timeout"
      );
      assert.equal(Object.keys(sw.tasks).length, 1, "the cancelled dispatch never created a task record");
      assert.equal(state.specialistCalls, 1, "the cancelled dispatch never reached the provider");
      assert.equal(sw.call_logs.length, 2, "only PLAN + DECOMPOSE settled; no phantom call for the cancelled dispatch");

      // Admission-only semantics: the already-admitted provider call was NOT
      // aborted. Release it and prove it completes normally and releases its slot.
      state.resolveGate();
      await waitFor(() => sw.call_logs.length === 3 && sw.final?.usage.total_tokens === env.coordinator.getBudget(sw.swarm_id).total_tokens);
      assert.deepEqual(state.specialistAborts, [false], "the running call's pipeline abort signal must stay unaborted");
      const holder = Object.values(sw.tasks)[0];
      assert.equal(holder.status, "failed");
      assert.equal(holder.envelope, undefined, "late output cannot reopen a cancelled task");
      assert.equal(Object.values(sw.final!.models_used).reduce((n, model) => n + model.calls, 0), 3);
      const saved = JSON.parse(readFileSync(join(dir, "cancel.json"), "utf8"));
      assert.equal(saved.tasks[holder.task_id].status, "failed");
      assert.equal(saved.final.usage.total_tokens, sw.final!.usage.total_tokens);
      assert.equal(saved.budget_snapshot.total_tokens, sw.final!.usage.total_tokens);
      assert.equal(saved.call_logs.length, 3);
      assert.equal(sw.call_logs.length, 3, "the running call settles and is logged truthfully after cancellation");
      assert.ok(sw.call_logs.some((l) => l.tier === "specialist" && !l.error));
      assert.equal(sw.final!.status, "partial_terminated", "the late completion must not deliver");
      assert.equal(getAutonomyState(sw)!.status, "failed");

      // Continuing the cancelled swarm is safe: it reports the terminated state
      // without re-running work or falsely delivering.
      const callsBefore = env.mock.calls.length;
      const cont = toolJson(
        await env.client.callTool({ name: "swarm_run_autonomous", arguments: { swarm_id: sw.swarm_id } })
      );
      assert.equal(cont.status, "terminated");
      assert.equal((cont.final as { status: string }).status, "partial_terminated");
      assert.equal(env.mock.calls.length, callsBefore, "continuation must not issue new provider calls");
      assert.equal(state.specialistCalls, 1);
    } finally {
      state.resolveGate();
      await closeEnv(env);
      if (previous === undefined) delete process.env.BUILDING_BLOCKS_CHECKPOINT_DIR;
      else process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bounds the queue wait with limits.timeout_seconds_per_task by default (no cancellation)", { timeout: 20000 }, async () => {
    const state = makeState();
    const env = await makeEnv(state);
    try {
      const call = env.client.callTool({
        name: "swarm_run_autonomous",
        arguments: runArgs({ max_concurrent_specialists: 1, timeout_seconds_per_task: 1 }),
      });
      await waitFor(() => state.specialistCalls >= 1);
      const sw = env.coordinator.getSwarm(state.swarmId!);

      // No abort: the queued dispatch must time out after exactly 1000ms
      // (the configured task timeout), and the integration call queued behind
      // the still-running holder times out on the same bound.
      const result = toolJson(await call);
      assert.equal(result.status, "failed");
      assert.equal((result.final as { status: string }).status, "partial_terminated", "a timed-out run must never deliver");
      const escalations = result.escalations as Array<{ reason: string }>;
      assert.ok(
        escalations.some((e) => /Timed out after 1000ms waiting for an autonomous call slot/.test(e.reason)),
        `queue wait must default to timeout_seconds_per_task * 1000: ${JSON.stringify(escalations)}`
      );
      assert.equal(state.specialistCalls, 1, "the timed-out dispatch never reached the provider");
      assert.equal(Object.keys(sw.tasks).length, 1);

      // The running holder is untouched by the admission timeouts.
      state.resolveGate();
      await waitFor(() => sw.call_logs.length === 3 && sw.final?.usage.total_tokens === env.coordinator.getBudget(sw.swarm_id).total_tokens);
      assert.equal(Object.values(sw.tasks)[0].status, "failed");
      assert.deepEqual(state.specialistAborts, [false]);
      assert.equal(sw.call_logs.length, 3);
    } finally {
      state.resolveGate();
      await closeEnv(env);
    }
  });

  it("a healthy queue wait under the bound still delivers with the real cap enforced", { timeout: 20000 }, async () => {
    const state = makeState();
    const env = await makeEnv(state);
    try {
      const call = env.client.callTool({
        name: "swarm_run_autonomous",
        arguments: runArgs({ max_concurrent_specialists: 1, timeout_seconds_per_task: 5 }),
      });
      await waitFor(() => state.specialistCalls >= 1);
      // Release the holder promptly: the queued dispatch waits only a few ms,
      // far under the 5s bound, and must be admitted (no spurious timeout).
      state.resolveGate();
      const result = toolJson(await call);
      assert.equal(result.status, "delivered");
      assert.equal((result.final as { status: string }).status, "delivered");
      assert.equal(result.peak_concurrent_calls, 1, "the cap of 1 must hold across all tiers");
      assert.equal(state.specialistCalls, 2, "both dispatches admitted and executed");
      assert.deepEqual(state.specialistAborts, [false, false]);
      const sw = env.coordinator.getSwarm(state.swarmId!);
      assert.equal(Object.values(sw.tasks).filter((t) => t.status === "accepted").length, 2);
    } finally {
      state.resolveGate();
      await closeEnv(env);
    }
  });
});

// ---------------------------------------------------------------------------
// Guard-level regressions for the run-wide constructor defaults used by the
// MCP wiring (per-call options still override; no defaults = legacy behavior).
// ---------------------------------------------------------------------------

function swarmFixture(): SwarmRecord {
  return {
    swarm_id: "sw_guard_defaults",
    orchestrator: { agent_id: "sw_guard_defaults_orchestrator", status: "idle" },
    teams: {},
    tasks: {},
    blackboard: { messages: [], kv: {}, decisions: [], issues: [], contracts: {} },
    events: [],
    call_logs: [],
    updated_at: new Date().toISOString(),
  } as unknown as SwarmRecord;
}

describe("AutonomyCallGuard: run-wide constructor defaults", () => {
  it("default abort applies to dispatches without per-call options (refund, no leak)", { timeout: 10000 }, async () => {
    const controller = new AbortController();
    const guard = new AutonomyCallGuard(1, 10, { abort: controller.signal });
    const sw = swarmFixture();
    let releaseHolder!: () => void;
    const gate = new Promise<void>((r) => (releaseHolder = r));
    const holder = guard.run(sw, async () => { await gate; return "holder"; });
    await sleep(5);
    let ran = false;
    const queued = guard.run(sw, async () => { ran = true; return "queued"; });
    await sleep(5);
    controller.abort();
    await assert.rejects(() => queued, /Aborted while waiting/);
    assert.equal(ran, false);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0, "default-signal listener removed on cancel");
    releaseHolder();
    assert.equal(await holder, "holder");
    assert.equal(guard.admittedCalls, 1, "cancelled default-signal admission refunded");
    assert.equal(guard.activeCalls, 0, "the running holder still releases its slot");
    // The run-wide signal stays aborted: future admissions are refused before
    // taking a slot or consuming the call budget (cancellation stops the run).
    let laterRan = false;
    await assert.rejects(
      () => guard.run(sw, async () => { laterRan = true; return "later"; }),
      /Aborted before/
    );
    assert.equal(laterRan, false);
    assert.equal(guard.admittedCalls, 1);
    assert.equal(guard.activeCalls, 0);
  });

  it("per-call timeoutMs overrides the default; default abort still applies alongside it", { timeout: 10000 }, async () => {
    const guard = new AutonomyCallGuard(1, 10, { timeoutMs: 5000 });
    const sw = swarmFixture();
    const holder = guard.run(sw, async () => { await sleep(30); return "holder"; });
    await sleep(5);
    const queued = guard.run(sw, async () => "queued", { timeoutMs: 5 });
    await assert.rejects(() => queued, /Timed out after 5ms/);
    assert.equal(await holder, "holder");
    assert.equal(guard.activeCalls, 0);
    assert.equal(guard.admittedCalls, 1);

    const controller = new AbortController();
    const guard2 = new AutonomyCallGuard(1, 10, { abort: controller.signal, timeoutMs: 5000 });
    let releaseHolder2!: () => void;
    const gate2 = new Promise<void>((r) => (releaseHolder2 = r));
    const holder2 = guard2.run(sw, async () => { await gate2; return "holder2"; });
    await sleep(5);
    const queued2 = guard2.run(sw, async () => "queued2", { timeoutMs: 5000 });
    await sleep(5);
    controller.abort();
    await assert.rejects(() => queued2, /Aborted while waiting/);
    releaseHolder2();
    assert.equal(await holder2, "holder2");
    assert.equal(guard2.activeCalls, 0);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });

  it("pre-aborted default signal rejects before admission (no slot, no admission)", async () => {
    const controller = new AbortController();
    controller.abort();
    const guard = new AutonomyCallGuard(2, 5, { abort: controller.signal });
    const sw = swarmFixture();
    let ran = false;
    await assert.rejects(
      () => guard.run(sw, async () => { ran = true; return "x"; }),
      /Aborted before/
    );
    assert.equal(ran, false);
    assert.equal(guard.admittedCalls, 0);
    assert.equal(guard.activeCalls, 0);
  });

  it("no defaults preserves the legacy unbounded, uncancellable admission", { timeout: 10000 }, async () => {
    const guard = new AutonomyCallGuard(1, 10);
    const sw = swarmFixture();
    const holder = guard.run(sw, async () => { await sleep(20); return "holder"; });
    await sleep(5);
    const queued = guard.run(sw, async () => "queued");
    assert.equal(await holder, "holder");
    assert.equal(await queued, "queued", "without defaults the waiter is admitted on handoff, never timed out");
    assert.equal(guard.admittedCalls, 2);
    assert.equal(guard.activeCalls, 0);
  });
});
