/**
 * Independent black-box regression suite for the runtime overhaul.
 *
 * Translates the diagnostic probes from building-blocks-reassessment.md /
 * reassess.mjs (assessment of commit 2e5922f) into pass/fail assertions of the
 * intended guarantees. Public coordinator/server API only, local MockAdapter
 * only, no network. Failures are expected against the pre-overhaul runtime;
 * each assertion message reports the observed violation.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createBuildingBlocksServer } from "../src/server.js";
import { MockAdapter } from "../src/adapters/mock.js";
import { createDefaultAdapterRegistry } from "../src/adapters/index.js";
import type { FinalDeliverable, TaskRecord } from "../src/types.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const TOKENS_PER_CALL = 2000; // mock reports 1600 input + 400 output per call
const BUDGET = 10_000; // admits at most 5 calls at 2000 tokens each
const MAX_ADMITTED_CALLS = BUDGET / TOKENS_PER_CALL;

interface SetupOptions {
  budget?: number;
  providerCap?: number;
  repairFirstCall?: boolean;
}

async function setup(opts: SetupOptions = {}) {
  const marker = `UPSTREAM_${crypto.randomUUID().slice(0, 8)}`;
  const messageMarker = `MESSAGE_${crypto.randomUUID().slice(0, 8)}`;

  let active = 0;
  let peak = 0;
  const agentActive = new Map<string, number>();
  const agentPeak = new Map<string, number>();

  const { registry } = createDefaultAdapterRegistry();
  const mock = new MockAdapter("mock", async (_req, _entry, ctx) => {
    active += 1;
    peak = Math.max(peak, active);
    const running = (agentActive.get(ctx.agent_id) ?? 0) + 1;
    agentActive.set(ctx.agent_id, running);
    agentPeak.set(ctx.agent_id, Math.max(agentPeak.get(ctx.agent_id) ?? 0, running));
    await sleep(8);
    active -= 1;
    agentActive.set(ctx.agent_id, agentActive.get(ctx.agent_id)! - 1);
    const envelope = {
      status: "complete",
      deliverable: { result: marker },
      assumptions: [],
      needs: [],
      self_check: { passed: true, notes: "ok" },
    };
    return {
      text: opts.repairFirstCall && mock.calls.length === 1 ? "invalid" : JSON.stringify(envelope),
      usage: { input_tokens: 1600, output_tokens: 400 },
    };
  });
  registry.register(mock);

  const { coordinator: c } = createBuildingBlocksServer({ adapters: registry });
  const init = await c.initSwarm({
    request: "Create an advanced 3D model of a medieval knight, battle-worn, game-ready",
    complexity: "XL",
    models: { specialist_default: { provider: "mock", model: "mock-fast" } },
    model_bindings: {
      tiers: {
        orchestrator: "specialist_default",
        team_lead: "specialist_default",
        specialist: "specialist_default",
      },
    },
    budgets: {
      token_budget_total: opts.budget ?? 500_000,
      ...(opts.providerCap ? { per_provider: { mock: { max_concurrent: opts.providerCap } } } : {}),
    },
    skip_validation_pings: true,
  });
  assert.ok(init.suggested_plan, "XL knight request must produce a suggested plan");
  c.submitPlan(init.suggested_plan);
  c.spawnTeam(init.swarm_id);

  const sw = c.getSwarm(init.swarm_id);
  const agents = Object.values(sw.teams).flatMap((t) => t.specialists);
  assert.ok(agents.length >= 3, "harness needs at least 3 spawned specialists");

  const dispatch = (i = 0, depends_on: string[] = [], execute = true): Promise<TaskRecord> => {
    const a = agents[i % agents.length];
    return c.dispatchTask({
      swarm_id: init.swarm_id,
      team_id: a.team_id,
      agent_id: a.agent_id,
      specialist_role: a.role_id,
      task: {
        model: "specialist_default",
        objective: `Draw shape ${i}`,
        output_spec: "JSON",
        acceptance: ["Ready"],
        depends_on,
      },
      execute,
    });
  };

  const stats = () => ({
    calls: mock.calls.length,
    peak,
    tokens: c.getBudget(init.swarm_id).total_tokens,
    statuses: Object.values(sw.tasks).reduce<Record<string, number>>((r, t) => {
      r[t.status] = (r[t.status] ?? 0) + 1;
      return r;
    }, {}),
  });

  return {
    c,
    sw,
    mock,
    agents,
    dispatch,
    stats,
    marker,
    messageMarker,
    swarm_id: init.swarm_id,
    limits: init.limits,
    agentPeak: (agentId: string) => agentPeak.get(agentId) ?? 0,
  };
}

type Harness = Awaited<ReturnType<typeof setup>>;

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(10);
  }
  return predicate();
}

// Dispatch may execute synchronously (pre-overhaul) or enqueue for a scheduler
// (post-overhaul); drain in-flight work before reading counters.
async function waitIdle(h: Harness, timeoutMs = 5000): Promise<void> {
  await waitFor(
    () => !Object.values(h.sw.tasks).some((t) => t.status === "running" || t.status === "queued"),
    timeoutMs
  );
  await sleep(100);
}

type MergeOutcome = { threw: false; final: FinalDeliverable } | { threw: true; error: unknown };

function attemptMerge(
  h: Harness,
  gate_results?: Array<{ gate_id: string; passed: boolean; notes?: string }>
): MergeOutcome {
  try {
    return { threw: false, final: h.c.mergeSwarm({ swarm_id: h.swarm_id, gate_results }) };
  } catch (error) {
    return { threw: true, error };
  }
}

// Refusing the merge outright is acceptable enforcement; returning "delivered" is not.
function assertNotDelivered(h: Harness, outcome: MergeOutcome, context: string): void {
  if (outcome.threw) return;
  assert.notEqual(
    outcome.final.status,
    "delivered",
    `${context}: merge reported delivered (gate_results=${JSON.stringify(outcome.final.gate_results)}, stats=${JSON.stringify(h.stats())})`
  );
}

const TERMINAL_OR_REVIEWABLE = ["awaiting_review", "accepted", "failed", "frozen_budget", "rejected", "blocked"];

describe("Reassessment: concurrency & budget guarantees", () => {
  it("40 parallel dispatches respect the global concurrency cap and still complete all work", async () => {
    const h = await setup();
    const cap = h.limits.max_concurrent_specialists;
    const results = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => h.dispatch(i)));
    await waitFor(
      () => Object.values(h.sw.tasks).every((t) => TERMINAL_OR_REVIEWABLE.includes(t.status)),
      10_000
    );
    const s = h.stats();
    assert.ok(
      s.peak <= cap,
      `global concurrency cap violated: peak=${s.peak} provider calls in flight, cap=${cap} (40 simultaneous dispatches)`
    );
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(
      rejected.length,
      0,
      `dispatches must queue under the cap, not fail: ${rejected.map((r) => String((r as PromiseRejectedResult).reason)).join("; ")}`
    );
    assert.equal(s.calls, 40, `all 40 dispatched tasks must execute exactly once (calls=${s.calls})`);
    assert.ok(
      Object.values(h.sw.tasks).every((t) => t.status === "awaiting_review" || t.status === "accepted"),
      `all 40 tasks must reach review: ${JSON.stringify(s.statuses)}`
    );
  });

  it("30 sequential tasks stay within a 10,000-token budget", async () => {
    const h = await setup({ budget: BUDGET });
    for (let i = 0; i < 30; i++) {
      try {
        await h.dispatch(i);
      } catch {
        // explicit admission refusal once the budget is exhausted is acceptable
      }
    }
    await waitIdle(h);
    const s = h.stats();
    assert.ok(s.tokens <= BUDGET, `sequential budget overspend: ${s.tokens} tokens consumed against a ${BUDGET}-token budget (calls=${s.calls})`);
    assert.ok(s.calls <= MAX_ADMITTED_CALLS, `sequential: ${s.calls} provider calls exceeds the ${MAX_ADMITTED_CALLS} calls the budget can fund`);
    assert.ok(s.calls >= 1, "budget must admit work while tokens remain");
    const reviewable = Object.values(h.sw.tasks).filter((t) => t.status === "awaiting_review" || t.status === "accepted").length;
    assert.equal(reviewable, s.calls, `each funded provider call must produce one reviewable task (calls=${s.calls}, reviewable=${reviewable}, statuses=${JSON.stringify(s.statuses)})`);
    assert.ok(!Object.values(h.sw.tasks).some((t) => t.status === "running"), "no task may remain running after sequential dispatches settle");
  });

  it("30 parallel tasks cannot oversubscribe a 10,000-token budget", async () => {
    const h = await setup({ budget: BUDGET });
    await Promise.allSettled(Array.from({ length: 30 }, (_, i) => h.dispatch(i)));
    await waitIdle(h);
    const s = h.stats();
    assert.ok(
      s.tokens <= BUDGET,
      `parallel budget oversubscription: ${s.tokens} tokens consumed against a ${BUDGET}-token budget (calls=${s.calls}, peak=${s.peak})`
    );
    assert.ok(s.calls <= MAX_ADMITTED_CALLS, `parallel burst made ${s.calls} provider calls; the budget funds at most ${MAX_ADMITTED_CALLS}`);
    assert.ok(s.calls >= 1, "budget must admit work while tokens remain");
  });

  it("provider capacity=1 serializes calls AND still prevents budget oversubscription", async () => {
    const h = await setup({ budget: BUDGET, providerCap: 1 });
    await Promise.allSettled(Array.from({ length: 30 }, (_, i) => h.dispatch(i)));
    await waitIdle(h);
    const s = h.stats();
    assert.ok(s.peak <= 1, `provider cap violated: peak=${s.peak} concurrent calls with per_provider.mock.max_concurrent=1`);
    assert.ok(
      s.tokens <= BUDGET,
      `capacity=1 still oversubscribed the budget: ${s.tokens} tokens against ${BUDGET} (calls=${s.calls}); serialization alone must not bypass budget admission`
    );
    assert.ok(s.calls <= MAX_ADMITTED_CALLS, `serialized burst made ${s.calls} provider calls; the budget funds at most ${MAX_ADMITTED_CALLS}`);
    assert.ok(s.calls >= 1, "budget must admit work while tokens remain");
  });

  it("8 simultaneous dispatches to one specialist identity never overlap", async () => {
    const h = await setup();
    const target = h.agents[0];
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        h.c.dispatchTask({
          swarm_id: h.swarm_id,
          team_id: target.team_id,
          agent_id: target.agent_id,
          specialist_role: target.role_id,
          task: {
            model: "specialist_default",
            objective: `Contended shape ${i}`,
            output_spec: "JSON",
            acceptance: ["Ready"],
          },
          execute: true,
        })
      )
    );
    await waitIdle(h);
    const perAgent = h.agentPeak(target.agent_id);
    assert.ok(
      perAgent <= 1,
      `single-agent isolation violated: peak=${perAgent} concurrent provider calls for identity ${target.agent_id} under 8 simultaneous dispatches (statuses=${JSON.stringify(h.stats().statuses)})`
    );
    // Serialized completion or explicit capacity refusal are both acceptable;
    // a fulfilled dispatch must not leave its task stuck.
    for (const r of results) {
      if (r.status === "fulfilled") {
        assert.ok(
          TERMINAL_OR_REVIEWABLE.includes(r.value.status),
          `dispatch for ${target.agent_id} settled with task still in status "${r.value.status}"`
        );
      }
    }
  });

  it("malformed-output repair accounts for both provider calls in the budget", async () => {
    const h = await setup({ repairFirstCall: true });
    const t = await h.dispatch();
    await waitIdle(h);
    const s = h.stats();
    assert.equal(s.calls, 2, `malformed output + successful repair must produce exactly 2 provider calls (got ${s.calls})`);
    assert.equal(
      s.tokens,
      2 * TOKENS_PER_CALL,
      `repair accounting: expected ${2 * TOKENS_PER_CALL} tokens (2 calls x ${TOKENS_PER_CALL}), got ${s.tokens}`
    );
    assert.equal(t.status, "awaiting_review", `repaired task must reach review (status=${t.status}, error=${JSON.stringify(t.error ?? null)})`);
    assert.equal(t.produced_by?.repaired, true, "successful repair must be flagged on produced_by");
  });
});

describe("Reassessment: delivery & review integrity", () => {
  it("an empty swarm (zero dispatched tasks) cannot be delivered", async () => {
    const h = await setup();
    assert.equal(h.mock.calls.length, 0, "precondition: no work dispatched");
    const outcome = attemptMerge(h);
    assertNotDelivered(h, outcome, "empty swarm with zero executed tasks");
    if (!outcome.threw) {
      const artifacts = outcome.final.team_deliverables.flatMap((td) => td.artifacts);
      assert.equal(artifacts.length, 0, `empty swarm shipped ${artifacts.length} artifact(s)`);
    }
  });

  it("failed acceptance gates block delivery even when work was accepted", async () => {
    const h = await setup();
    const t = await h.dispatch();
    assert.equal(t.status, "awaiting_review");
    await h.c.reviewTask({ swarm_id: h.swarm_id, task_id: t.task_id, verdict: "accept" });
    const gates = h.sw.blackboard.plan!.gates;
    assert.ok(gates.length > 0, "plan must define acceptance gates");
    const outcome = attemptMerge(
      h,
      gates.map((g) => ({ gate_id: g.gate_id, passed: false, notes: "regression: forced gate failure" }))
    );
    assertNotDelivered(h, outcome, "all acceptance gates reported passed=false");
    if (!outcome.threw) {
      for (const g of outcome.final.gate_results) {
        assert.equal(g.passed, false, `gate ${g.gate_id} failure must be preserved in the final record`);
      }
    }
  });

  it("unreviewed (awaiting_review) artifacts are not merged as accepted deliverables", async () => {
    const h = await setup();
    const t = await h.dispatch();
    assert.equal(t.status, "awaiting_review", "precondition: task executed but never reviewed");
    const outcome = attemptMerge(h);
    if (!outcome.threw) {
      const artifacts = outcome.final.team_deliverables.flatMap((td) => td.artifacts);
      assert.ok(
        !artifacts.some((a) => a.task_id === t.task_id),
        `unreviewed task ${t.task_id} (awaiting_review) was merged into the final package`
      );
      assert.ok(
        !JSON.stringify(outcome.final).includes(h.marker),
        "unreviewed deliverable content reached the final package"
      );
      for (const a of artifacts) {
        assert.equal(
          h.sw.tasks[a.task_id]?.status,
          "accepted",
          `merged artifact ${a.task_id} comes from a task that is not accepted`
        );
      }
    }
  });

  it("a never-executed task cannot be accepted (null acceptance)", async () => {
    const h = await setup();
    let created: TaskRecord | undefined;
    try {
      created = await h.dispatch(2, ["missing"]);
    } catch {
      // refusing dispatch against a missing dependency is valid enforcement
    }
    if (!created) {
      assert.equal(h.mock.calls.length, 0, "refused dispatch must not reach the provider");
      return;
    }
    const pending = created;
    assert.equal(pending.status, "pending_deps", "precondition: task with a missing dependency must not execute");
    assert.equal(h.mock.calls.length, 0, "precondition: no provider call for the pending task");

    let refused = false;
    try {
      const res = await h.c.reviewTask({ swarm_id: h.swarm_id, task_id: pending.task_id, verdict: "accept" });
      refused = res.task.status !== "accepted";
    } catch {
      refused = true;
    }
    const record = h.sw.tasks[pending.task_id];
    assert.ok(
      refused,
      `a never-executed task was accepted: status=${record.status}, deliverable=${JSON.stringify(record.envelope?.deliverable ?? null)}`
    );
    assert.notEqual(record.status, "accepted", "task state must not become accepted without a reviewable result");

    const outcome = attemptMerge(h);
    if (!outcome.threw) {
      const artifacts = outcome.final.team_deliverables.flatMap((td) => td.artifacts);
      assert.ok(
        !artifacts.some((a) => a.task_id === pending.task_id),
        "never-executed task shipped in the final package"
      );
      assert.ok(
        artifacts.every((a) => a.deliverable !== null && a.deliverable !== undefined),
        `null deliverable shipped in the final package: ${JSON.stringify(artifacts)}`
      );
    }
  });
});

describe("Reassessment: dependency scheduling & information flow", () => {
  it("accepting an upstream task automatically executes its dependent downstream task", async () => {
    const h = await setup();
    const a = await h.dispatch(0);
    const b = await h.dispatch(1, [a.task_id]);
    assert.equal(b.status, "pending_deps", "downstream task must wait for its dependency");
    const review = await h.c.reviewTask({ swarm_id: h.swarm_id, task_id: a.task_id, verdict: "accept" });
    assert.ok(review.unblocked_tasks.includes(b.task_id), "acceptance must unblock the dependent task");
    const executed = await waitFor(
      () => h.sw.tasks[b.task_id].status === "awaiting_review" || h.sw.tasks[b.task_id].status === "accepted",
      5000
    );
    assert.ok(
      executed,
      `dependent task was not auto-executed after upstream acceptance: status=${h.sw.tasks[b.task_id].status}, stats=${JSON.stringify(h.stats())}`
    );
    assert.ok(
      h.mock.calls.some((call) => call.ctx.task_id === b.task_id),
      "no provider call recorded for the dependent task"
    );
  });

  it("accepted upstream artifacts are included in downstream provider requests", async () => {
    const h = await setup();
    const a = await h.dispatch(0);
    assert.equal(a.status, "awaiting_review");
    assert.ok(
      JSON.stringify(a.envelope?.deliverable ?? {}).includes(h.marker),
      "precondition: upstream deliverable carries the marker"
    );
    await h.c.reviewTask({ swarm_id: h.swarm_id, task_id: a.task_id, verdict: "accept" });
    const b = await h.dispatch(1, [a.task_id]);
    await waitFor(() => TERMINAL_OR_REVIEWABLE.includes(h.sw.tasks[b.task_id].status), 5000);
    const call = h.mock.calls.find((x) => x.ctx.task_id === b.task_id);
    assert.ok(call, `downstream task ${b.task_id} never reached the provider (status=${h.sw.tasks[b.task_id].status})`);
    assert.ok(
      JSON.stringify(call.req).includes(h.marker),
      `accepted upstream artifact ${h.marker} missing from the downstream provider request`
    );
  });

  it("messages addressed to a specialist are delivered into its next provider request", async () => {
    const h = await setup();
    const recipient = h.agents[1];
    const lead = h.sw.teams[recipient.team_id].lead;
    assert.ok(lead, "team lead must be spawned");
    const msg = h.c.sendMessage({
      swarm_id: h.swarm_id,
      from: lead.agent_id,
      to: recipient.agent_id,
      body: h.messageMarker,
    });
    assert.equal(msg.to, recipient.agent_id, "message must be addressed to the recipient specialist");
    const t = await h.c.dispatchTask({
      swarm_id: h.swarm_id,
      team_id: recipient.team_id,
      agent_id: recipient.agent_id,
      specialist_role: recipient.role_id,
      task: {
        model: "specialist_default",
        objective: "Follow up on the lead message",
        output_spec: "JSON",
        acceptance: ["Ready"],
      },
      execute: true,
    });
    await waitFor(() => TERMINAL_OR_REVIEWABLE.includes(h.sw.tasks[t.task_id].status), 5000);
    const call = h.mock.calls.find((x) => x.ctx.task_id === t.task_id);
    assert.ok(call, `recipient task ${t.task_id} never reached the provider (status=${h.sw.tasks[t.task_id].status})`);
    assert.ok(
      JSON.stringify(call.req).includes(h.messageMarker),
      `message ${h.messageMarker} addressed to ${recipient.agent_id} was not delivered into its provider request`
    );
  });
});
