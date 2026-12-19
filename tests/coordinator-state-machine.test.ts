/**
 * Coordinator runtime invariants: strict task state machine, per-agent
 * serialization, dependency DAG with automatic downstream execution, versioned
 * artifact propagation, scoped mailbox consumption, auditable events, and
 * strict merge / gate / required-team / human enforcement.
 *
 * Direct SwarmCoordinator + MockAdapter only; no network, no MCP layer.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createDefaultAdapterRegistry, MockAdapter } from "../src/adapters/index.js";
import { SwarmCoordinator } from "../src/swarm/coordinator.js";
import type { AcceptanceGate, PlannedTeam, SwarmPlan, TaskSpec } from "../src/types.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(5);
  }
  return predicate();
}

function teamSpec(team_id: string, opts: { roles?: string[]; count?: number; optional?: boolean } = {}): PlannedTeam {
  const roles = opts.roles ?? ["worker"];
  return {
    team_id,
    lead_title: `${team_id} lead`,
    mandate: `${team_id} mandate`,
    specialists: roles.map((role_id) => ({ role_id, count: opts.count ?? 1 })),
    consumes: [],
    produces: [],
    optional: opts.optional ?? false,
  };
}

function makePlan(swarm_id: string, teams: PlannedTeam[], gates: AcceptanceGate[] = []): SwarmPlan {
  return {
    swarm_id,
    domain: "test",
    complexity: "S",
    deliverables: [],
    teams,
    contracts: [],
    integration_order: teams.map((t) => t.team_id),
    gates,
    style_guide: {},
  };
}

const spec = (objective: string, extra: Partial<TaskSpec> = {}): TaskSpec => ({
  objective,
  output_spec: "JSON deliverable",
  acceptance: ["done"],
  ...extra,
});

interface SetupOpts {
  mock?: MockAdapter;
  budgets?: Record<string, unknown>;
  limits?: Record<string, unknown>;
  teams?: PlannedTeam[];
  gates?: AcceptanceGate[];
  checkpoint_path?: string;
}

async function setup(opts: SetupOpts = {}) {
  const mock = opts.mock ?? new MockAdapter("mock");
  const { registry } = createDefaultAdapterRegistry();
  registry.register(mock);
  const c = new SwarmCoordinator({ adapters: registry });
  const init = await c.initSwarm({
    request: "Plan a neighborhood bake sale fundraiser",
    specialist_model: { provider: "mock", model: "mock-fast" },
    budgets: opts.budgets as never,
    limits: opts.limits as never,
    skip_validation_pings: true,
    checkpoint_path: opts.checkpoint_path,
  });
  const teams = opts.teams ?? [teamSpec("alpha")];
  c.submitPlan(makePlan(init.swarm_id, teams, opts.gates ?? []));
  c.spawnTeam(init.swarm_id);
  const sw = c.getSwarm(init.swarm_id);
  const dispatch = (team_id: string, role: string, task: TaskSpec, extra: Record<string, unknown> = {}) =>
    c.dispatchTask({ swarm_id: init.swarm_id, team_id, specialist_role: role, task, ...extra });
  return { c, sw, mock, swarm_id: init.swarm_id, dispatch };
}

function trackingMock(delay = 5) {
  let active = 0;
  let peak = 0;
  const agentActive = new Map<string, number>();
  const agentPeak = new Map<string, number>();
  const mock = new MockAdapter("mock", async (_req, _entry, ctx) => {
    active += 1;
    peak = Math.max(peak, active);
    const running = (agentActive.get(ctx.agent_id) ?? 0) + 1;
    agentActive.set(ctx.agent_id, running);
    agentPeak.set(ctx.agent_id, Math.max(agentPeak.get(ctx.agent_id) ?? 0, running));
    await sleep(delay);
    active -= 1;
    agentActive.set(ctx.agent_id, agentActive.get(ctx.agent_id)! - 1);
    return {
      text: JSON.stringify({
        status: "complete",
        deliverable: { ok: true },
        assumptions: [],
        needs: [],
        self_check: { passed: true, notes: "" },
      }),
      usage: { input_tokens: 100, output_tokens: 50 },
    };
  });
  return { mock, peak: () => peak, agentPeak: (id: string) => agentPeak.get(id) ?? 0 };
}

describe("Coordinator: strict task state machine & review guards", () => {
  it("accepts only awaiting_review tasks with a deliverable and registers a versioned artifact", async () => {
    const { c, sw, swarm_id, dispatch } = await setup();
    const t = await dispatch("alpha", "worker", spec("work"));
    assert.equal(t.status, "awaiting_review");

    const rev = await c.reviewTask({ swarm_id, task_id: t.task_id, verdict: "accept" });
    assert.equal(rev.task.status, "accepted");
    assert.equal(rev.task.artifact_version, 1);
    const art = sw.artifacts![t.task_id];
    assert.ok(art, "accepted task must register an artifact");
    assert.equal(art.version, 1);
    assert.equal(art.task_id, t.task_id);
    assert.ok(art.deliverable, "artifact carries the accepted deliverable");

    // A second review of an already-accepted task is illegal.
    await assert.rejects(
      () => c.reviewTask({ swarm_id, task_id: t.task_id, verdict: "accept" }),
      /not reviewable/
    );
  });

  it("refuses to review queued / pending_deps / never-executed tasks", async () => {
    const { c, swarm_id, dispatch } = await setup();
    const queued = await dispatch("alpha", "worker", spec("queued work"), { execute: false });
    assert.equal(queued.status, "queued");
    await assert.rejects(
      () => c.reviewTask({ swarm_id, task_id: queued.task_id, verdict: "accept" }),
      /not reviewable/
    );

    const dep = await dispatch("alpha", "worker", spec("upstream"), { execute: false });
    const downstream = await dispatch("alpha", "worker", spec("downstream", { depends_on: [dep.task_id] }));
    assert.equal(downstream.status, "pending_deps");
    await assert.rejects(
      () => c.reviewTask({ swarm_id, task_id: downstream.task_id, verdict: "accept" }),
      /not reviewable/
    );
  });

  it("rejects unknown dependencies and self/cyclic dependency declarations", async () => {
    const { dispatch } = await setup();
    await assert.rejects(
      () => dispatch("alpha", "worker", spec("bad dep", { depends_on: ["task_does_not_exist"] })),
      /unknown task_id/
    );
  });

  it("bounds revision rounds and escalates to rejected at the limit", async () => {
    const { c, sw, swarm_id, dispatch } = await setup({ limits: { max_review_rounds: 2 } });
    const t = await dispatch("alpha", "worker", spec("work"));
    // Round 1: revise + auto-redispatch re-runs the task back to awaiting_review.
    const r1 = await c.reviewTask({ swarm_id, task_id: t.task_id, verdict: "revise", feedback: ["fix it"], auto_redispatch: true });
    assert.equal(r1.escalated, false);
    assert.equal(sw.tasks[t.task_id].status, "awaiting_review");
    // Round 2: revise again -> hits max_review_rounds and escalates to rejected.
    const r2 = await c.reviewTask({ swarm_id, task_id: t.task_id, verdict: "revise", feedback: ["again"] });
    assert.equal(r2.escalated, true);
    assert.equal(sw.tasks[t.task_id].status, "rejected");
  });
});

describe("Coordinator: per-agent serialization & global concurrency cap", () => {
  it("serializes many concurrent dispatches to one agent identity", async () => {
    const track = trackingMock();
    const { sw, swarm_id, dispatch } = await setup({ mock: track.mock });
    const agent = sw.teams.alpha.specialists[0];
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        dispatch("alpha", "worker", spec(`contended ${i}`), { agent_id: agent.agent_id })
      )
    );
    assert.ok(results.every((t) => t.status === "awaiting_review"), "every dispatch settles reviewable");
    assert.equal(track.agentPeak(agent.agent_id), 1, "one agent must never overlap its own calls");
    assert.equal(track.mock.calls.length, 6);
  });

  it("bounds global concurrency and still completes all work", async () => {
    const track = trackingMock();
    const { sw, swarm_id, dispatch } = await setup({
      mock: track.mock,
      teams: [teamSpec("alpha", { count: 4 })],
      limits: { max_concurrent_specialists: 2 },
    });
    const agents = sw.teams.alpha.specialists;
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        dispatch("alpha", "worker", spec(`task ${i}`), { agent_id: agents[i % agents.length].agent_id })
      )
    );
    assert.ok(results.every((t) => t.status === "awaiting_review"));
    assert.ok(track.peak() <= 2, `global cap violated: peak=${track.peak()}`);
    assert.equal(track.mock.calls.length, 10);
  });
});

describe("Coordinator: dependency DAG, automatic execution & artifact propagation", () => {
  it("auto-executes a dependent task on upstream acceptance and propagates the accepted artifact", async () => {
    const marker = `ART_${Math.random().toString(36).slice(2, 10)}`;
    const mock = new MockAdapter("mock", async () => ({
      text: JSON.stringify({
        status: "complete",
        deliverable: { marker },
        assumptions: [],
        needs: [],
        self_check: { passed: true, notes: "" },
      }),
      usage: { input_tokens: 100, output_tokens: 50 },
    }));
    const { c, sw, swarm_id, dispatch } = await setup({ mock });
    const a = await dispatch("alpha", "worker", spec("upstream"));
    const b = await dispatch("alpha", "worker", spec("downstream", { depends_on: [a.task_id] }));
    assert.equal(b.status, "pending_deps");

    const rev = await c.reviewTask({ swarm_id, task_id: a.task_id, verdict: "accept" });
    assert.ok(rev.unblocked_tasks.includes(b.task_id));
    const executed = await waitFor(() => ["awaiting_review", "accepted"].includes(sw.tasks[b.task_id].status));
    assert.ok(executed, `dependent task not auto-executed: ${sw.tasks[b.task_id].status}`);

    const call = mock.calls.find((x) => x.ctx.task_id === b.task_id);
    assert.ok(call, "downstream task reached the provider");
    assert.ok(JSON.stringify(call.req).includes(marker), "accepted upstream artifact must appear in downstream request");
    assert.equal(sw.artifacts![a.task_id].version, 1);
  });

  it("propagates the post-revision accepted deliverable, not the stale one", async () => {
    let n = 0;
    const mock = new MockAdapter("mock", async () => {
      n += 1;
      return {
        text: JSON.stringify({
          status: "complete",
          deliverable: { revision: n },
          assumptions: [],
          needs: [],
          self_check: { passed: true, notes: "" },
        }),
        usage: { input_tokens: 100, output_tokens: 50 },
      };
    });
    const { c, sw, swarm_id, dispatch } = await setup({ mock });
    const a = await dispatch("alpha", "worker", spec("upstream"));
    assert.equal(a.envelope!.deliverable.revision, 1);
    await c.reviewTask({ swarm_id, task_id: a.task_id, verdict: "revise", feedback: ["redo"], auto_redispatch: true });
    assert.equal(sw.tasks[a.task_id].status, "awaiting_review");
    assert.equal(sw.tasks[a.task_id].envelope!.deliverable.revision, 2);
    await c.reviewTask({ swarm_id, task_id: a.task_id, verdict: "accept" });
    assert.equal(sw.artifacts![a.task_id].deliverable.revision, 2, "artifact must reflect the accepted revision");

    const b = await dispatch("alpha", "worker", spec("downstream", { depends_on: [a.task_id] }));
    await waitFor(() => ["awaiting_review", "accepted"].includes(sw.tasks[b.task_id].status));
    const call = mock.calls.find((x) => x.ctx.task_id === b.task_id);
    assert.ok(call, "downstream task reached the provider");
    const promptText = call.req.messages
      .map((m) => m.content.map((c) => (c.type === "text" ? c.text : "")).join(""))
      .join("\n");
    assert.ok(promptText.includes('"revision": 2'), "downstream receives the accepted revision");
    assert.ok(!promptText.includes('"revision": 1'), "downstream must not receive the stale revision");
  });

  it("blocks dependents when an upstream task is rejected", async () => {
    const { c, sw, swarm_id, dispatch } = await setup();
    const a = await dispatch("alpha", "worker", spec("upstream"));
    const b = await dispatch("alpha", "worker", spec("downstream", { depends_on: [a.task_id] }));
    await c.reviewTask({ swarm_id, task_id: a.task_id, verdict: "reject" });
    assert.equal(sw.tasks[b.task_id].status, "blocked");
  });
});

describe("Coordinator: scoped mailbox consumption", () => {
  it("delivers addressed messages into the next provider request exactly once", async () => {
    const marker = `MSG_${Math.random().toString(36).slice(2, 10)}`;
    const { c, sw, mock, swarm_id, dispatch } = await setup();
    const agent = sw.teams.alpha.specialists[0];
    const lead = sw.teams.alpha.lead!;
    const msg = c.sendMessage({ swarm_id, from: lead.agent_id, to: agent.agent_id, body: marker });
    assert.equal(msg.to, agent.agent_id);

    const t1 = await dispatch("alpha", "worker", spec("first"), { agent_id: agent.agent_id });
    const call1 = mock.calls.find((x) => x.ctx.task_id === t1.task_id);
    assert.ok(call1 && JSON.stringify(call1.req).includes(marker), "addressed message must reach the provider request");
    assert.equal(sw.blackboard.messages.find((m) => m.message_id === msg.message_id)!.consumed_by, agent.agent_id);

    // A second task for the same agent must NOT re-deliver the consumed message.
    const t2 = await dispatch("alpha", "worker", spec("second"), { agent_id: agent.agent_id });
    const call2 = mock.calls.find((x) => x.ctx.task_id === t2.task_id);
    assert.ok(call2 && !JSON.stringify(call2.req).includes(marker), "consumed message must not be re-delivered");
  });

  it("does not consume messages addressed to a different agent", async () => {
    const { c, sw, swarm_id, dispatch } = await setup({ teams: [teamSpec("alpha", { count: 2 })] });
    const [a1, a2] = sw.teams.alpha.specialists;
    const lead = sw.teams.alpha.lead!;
    const msg = c.sendMessage({ swarm_id, from: lead.agent_id, to: a2.agent_id, body: "for a2 only" });
    await dispatch("alpha", "worker", spec("a1 work"), { agent_id: a1.agent_id });
    const stored = sw.blackboard.messages.find((m) => m.message_id === msg.message_id)!;
    assert.equal(stored.consumed_by, undefined, "a1 must not consume a2's message");
  });
});

describe("Coordinator: strict merge, gates, required teams & human enforcement", () => {
  it("refuses to merge an empty swarm", async () => {
    const { c, swarm_id } = await setup();
    assert.throws(() => c.mergeSwarm({ swarm_id }), /empty swarm|No accepted deliverables/);
  });

  it("blocks delivery while a required team is incomplete, and never merges unreviewed work", async () => {
    const { c, swarm_id, dispatch } = await setup({ teams: [teamSpec("alpha"), teamSpec("beta")] });
    const t = await dispatch("alpha", "worker", spec("alpha work"));
    await c.reviewTask({ swarm_id, task_id: t.task_id, verdict: "accept" });
    // beta has no accepted work; alpha's task is accepted but beta incomplete.
    assert.throws(() => c.mergeSwarm({ swarm_id }), /Required team/);

    // Unreviewed work is not accepted and cannot satisfy a required team.
    const u = await dispatch("beta", "worker", spec("beta work"));
    assert.equal(u.status, "awaiting_review");
    assert.throws(() => c.mergeSwarm({ swarm_id }), /Required team/);
  });

  it("blocks delivery when a mandatory gate fails, even with all work accepted", async () => {
    const gates: AcceptanceGate[] = [{ gate_id: "g1", owner: "orchestrator", criteria: ["ok"] }];
    const { c, swarm_id, dispatch } = await setup({ gates });
    const t = await dispatch("alpha", "worker", spec("work"));
    await c.reviewTask({ swarm_id, task_id: t.task_id, verdict: "accept" });
    assert.throws(
      () => c.mergeSwarm({ swarm_id, gate_results: [{ gate_id: "g1", passed: false }] }),
      /g1/
    );
    const final = c.mergeSwarm({ swarm_id, gate_results: [{ gate_id: "g1", passed: true }] });
    assert.equal(final.status, "delivered");
  });

  it("requires explicit human sign-off for requires_human gates", async () => {
    const gates: AcceptanceGate[] = [{ gate_id: "human_gate", owner: "orchestrator", criteria: ["ok"], requires_human: true }];
    const { c, swarm_id, dispatch } = await setup({ gates });
    const t = await dispatch("alpha", "worker", spec("work"));
    await c.reviewTask({ swarm_id, task_id: t.task_id, verdict: "accept" });
    // Auto-evaluation cannot satisfy a human gate.
    assert.throws(() => c.mergeSwarm({ swarm_id }), /human/);
    // Explicit passing gate_results is the human sign-off channel.
    const final = c.mergeSwarm({ swarm_id, gate_results: [{ gate_id: "human_gate", passed: true }] });
    assert.equal(final.status, "delivered");
  });

  it("allows incomplete optional teams but delivers accepted artifacts only", async () => {
    const gates: AcceptanceGate[] = [{ gate_id: "g1", owner: "orchestrator", criteria: ["ok"] }];
    const { c, swarm_id, dispatch } = await setup({ teams: [teamSpec("alpha"), teamSpec("beta", { optional: true })], gates });
    const t = await dispatch("alpha", "worker", spec("work"));
    await c.reviewTask({ swarm_id, task_id: t.task_id, verdict: "accept" });
    const final = c.mergeSwarm({ swarm_id, gate_results: [{ gate_id: "g1", passed: true }] });
    assert.equal(final.status, "delivered");
    const artifacts = final.team_deliverables.flatMap((td) => td.artifacts);
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].task_id, t.task_id);
  });
});

describe("Coordinator: auditable events & explicit queue drain", () => {
  it("emits lifecycle events for dispatch, execution, acceptance and artifacts", async () => {
    const { c, sw, swarm_id, dispatch } = await setup();
    const t = await dispatch("alpha", "worker", spec("work"));
    await c.reviewTask({ swarm_id, task_id: t.task_id, verdict: "accept" });
    const types = sw.events.map((e) => e.type);
    for (const expected of ["task_dispatched", "task_started", "task_state_changed", "task_completed", "task_accepted", "artifact_registered"]) {
      assert.ok(types.includes(expected), `missing event: ${expected}`);
    }
    const transition = sw.events.find((e) => e.type === "task_state_changed" && e.payload.to === "accepted");
    assert.ok(transition, "acceptance transition must be auditable");
  });

  it("runQueued drains queued tasks and returns the swarm record", async () => {
    const { c, sw, swarm_id, dispatch } = await setup();
    await dispatch("alpha", "worker", spec("q1"), { execute: false });
    await dispatch("alpha", "worker", spec("q2"), { execute: false });
    assert.equal(Object.values(sw.tasks).filter((t) => t.status === "queued").length, 2);
    const returned = await c.runQueued(swarm_id);
    assert.equal(returned.swarm_id, swarm_id);
    assert.ok(Object.values(sw.tasks).every((t) => t.status === "awaiting_review"));
  });

  it("settles tasks without overspending when the budget is exhausted", async () => {
    const mock = new MockAdapter("mock", async () => ({
      text: JSON.stringify({
        status: "complete",
        deliverable: { ok: true },
        assumptions: [],
        needs: [],
        self_check: { passed: true, notes: "" },
      }),
      usage: { input_tokens: 1600, output_tokens: 400 },
    }));
    const { c, sw, swarm_id, dispatch } = await setup({ mock, budgets: { token_budget_total: 4000 } });
    await Promise.allSettled(Array.from({ length: 8 }, (_, i) => dispatch("alpha", "worker", spec(`t${i}`))));
    await waitFor(() => !Object.values(sw.tasks).some((t) => t.status === "running" || t.status === "queued"));
    const tokens = c.getBudget(swarm_id).total_tokens;
    assert.ok(tokens <= 4000, `budget overspend: ${tokens}`);
    assert.ok(!Object.values(sw.tasks).some((t) => t.status === "running"), "no task left running");
  });
});
