import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MockAdapter } from "../src/adapters/mock.js";
import { createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { AutonomyCallGuard, AutonomyLimitError, markMailConsumed } from "../src/swarm/autonomy-runtime.js";
import type { CallLogEntry, NormalizedRequest, CallContext, ModelEntry, RoleProfile, SwarmMessage, SwarmRecord } from "../src/types.js";
import { derive, timeline } from "../viewer/observability.js";

const FIXED_USAGE = { input_tokens: 1600, output_tokens: 400 };

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function message(
  partial: Partial<SwarmMessage> & { message_id: string; from: string; to: string; body: string }
): SwarmMessage {
  return {
    swarm_id: "sw_receipts",
    from_tier: "specialist",
    channel: "intra_team",
    timestamp: new Date().toISOString(),
    ...partial,
  };
}

function swarmFixture(messages: SwarmMessage[]): SwarmRecord {
  return {
    swarm_id: "sw_receipts",
    orchestrator: { agent_id: "sw_receipts_orchestrator", status: "idle" },
    teams: {
      alpha: {
        team_id: "alpha",
        lead: { agent_id: "alpha_lead", status: "idle" },
        specialists: [{ agent_id: "alpha_worker_1", status: "idle" }],
      },
    },
    tasks: {},
    blackboard: { messages, kv: {}, decisions: [], issues: [], contracts: {} },
    events: [],
    call_logs: [],
    updated_at: new Date().toISOString(),
  } as unknown as SwarmRecord;
}

function viewerOptions(sw: SwarmRecord) {
  return {
    rootId: sw.orchestrator!.agent_id,
    leadOf: (teamId: string) => `${teamId}_lead`,
    resolve: (id: string) => id,
  };
}

// ---------------------------------------------------------------------------
// Finding 3 / probe F: max_model_calls admission must be atomic.
// ---------------------------------------------------------------------------

describe("AutonomyCallGuard cap admission (judge Finding 3 / probe F)", () => {
  it("admits at most maxCalls under an 8-way concurrent burst against cap 5", async () => {
    const guard = new AutonomyCallGuard(8, 5);
    const sw = swarmFixture([]);
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        guard.run(sw, async () => {
          await new Promise((r) => setTimeout(r, 5));
          return i;
        })
      )
    );
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 5, "exactly cap-many logical executions may be admitted");
    assert.equal(rejected.length, 3);
    for (const r of rejected) {
      assert.ok(r.reason instanceof AutonomyLimitError);
      assert.equal((r.reason as AutonomyLimitError).kind, "call_cap");
    }
    assert.equal(guard.admittedCalls, 5);
    assert.equal(guard.activeCalls, 0, "no concurrency slot may leak after the burst");
    assert.ok(guard.peakConcurrent <= 8);
  });

  it("stays race-free when guarded calls resolve immediately (microtask burst)", async () => {
    const guard = new AutonomyCallGuard(400, 5);
    const sw = swarmFixture([]);
    const results = await Promise.allSettled(
      Array.from({ length: 40 }, (_, i) => guard.run(sw, async () => i))
    );
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 5);
    assert.equal(guard.admittedCalls, 5);
    assert.equal(guard.activeCalls, 0);
  });

  it("refuses admission once logged provider attempts reach the cap", async () => {
    const guard = new AutonomyCallGuard(8, 5);
    const sw = swarmFixture([]);
    for (let i = 0; i < 5; i++) sw.call_logs.push({} as CallLogEntry);
    await assert.rejects(
      () => guard.run(sw, async () => "x"),
      (e) => e instanceof AutonomyLimitError && e.kind === "call_cap"
    );
    assert.equal(guard.admittedCalls, 0, "rejection must not consume an admission");
    assert.equal(guard.activeCalls, 0, "rejection must not take a concurrency slot");
  });

  it("releases slots when guarded calls throw and keeps admitting up to the cap", { timeout: 10000 }, async () => {
    const guard = new AutonomyCallGuard(2, 10);
    const sw = swarmFixture([]);
    const burst = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        guard.run(sw, async () => {
          await new Promise((r) => setTimeout(r, 2));
          if (i % 2 === 0) throw new Error(`boom ${i}`);
          return i;
        })
      )
    );
    assert.equal(burst.filter((r) => r.status === "fulfilled").length, 3);
    assert.equal(burst.filter((r) => r.status === "rejected").length, 3);
    assert.equal(guard.activeCalls, 0, "failed calls must release their slots");
    assert.ok(guard.peakConcurrent <= 2, `peak ${guard.peakConcurrent} exceeded concurrency cap 2`);
    // Slots are reusable after failures: a fresh wave still runs (a leaked
    // slot would deadlock here and hit the test timeout).
    const after = await Promise.all([guard.run(sw, async () => "a"), guard.run(sw, async () => "b")]);
    assert.deepEqual(after, ["a", "b"]);
    assert.equal(guard.admittedCalls, 8);
    assert.equal(guard.activeCalls, 0);
  });

  it("queued waiters respect the concurrency cap and rejections take no slot", { timeout: 10000 }, async () => {
    const guard = new AutonomyCallGuard(1, 3);
    const sw = swarmFixture([]);
    const order: number[] = [];
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) =>
        guard.run(sw, async () => {
          order.push(i);
          await new Promise((r) => setTimeout(r, 2));
          return i;
        })
      )
    );
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 3);
    assert.equal(results.filter((r) => r.status === "rejected").length, 2);
    assert.equal(guard.peakConcurrent, 1);
    assert.equal(guard.activeCalls, 0);
    assert.deepEqual(order, [0, 1, 2], "admitted executions run in admission order");
  });

  it("distinguishes logical executions from provider attempts (tool-loop round-trips)", async () => {
    const guard = new AutonomyCallGuard(8, 10);
    const sw = swarmFixture([]);
    // Each logical execution produces two provider round-trips (e.g. a tool
    // iteration), recorded as separate attempt log entries.
    const twoAttempts = async () => {
      sw.call_logs.push({} as CallLogEntry, {} as CallLogEntry);
    };
    for (let i = 0; i < 4; i++) await guard.run(sw, twoAttempts);
    assert.equal(guard.admittedCalls, 4, "admitted counts logical executions");
    assert.equal(sw.call_logs.length, 8, "call_logs counts provider attempts");
    await guard.run(sw, twoAttempts);
    assert.equal(guard.admittedCalls, 5);
    assert.equal(sw.call_logs.length, 10);
    // Provider attempts reached the cap even though logical executions (5)
    // are still below it: admission reconciles against call_logs.length.
    await assert.rejects(
      () => guard.run(sw, async () => undefined),
      (e) => e instanceof AutonomyLimitError && e.kind === "call_cap"
    );
    assert.equal(guard.admittedCalls, 5);
    assert.equal(guard.activeCalls, 0);
  });
});

// ---------------------------------------------------------------------------
// Finding 4 / probe A2: reasoning-tier mail consumption must leave delivery
// evidence (consumed_by/consumed_at + message_consumed) the viewer understands.
// ---------------------------------------------------------------------------

describe("Reasoning-tier mail receipts (judge Finding 4 / probe A2)", () => {
  it("records consumed_by/consumed_at and message_consumed for lead-addressed mail only", () => {
    const mTeam = message({ message_id: "m_team", from: "alpha_worker_1", to: "team:alpha", body: "dependency ready" });
    const mDirect = message({ message_id: "m_direct", from: "alpha_worker_1", to: "alpha_lead", body: "direct note" });
    const mOrch = message({
      message_id: "m_orch",
      from: "alpha_lead",
      to: "orchestrator",
      channel: "lead_orchestrator",
      subject: "handoff",
      body: "handoff body",
    });
    const mSpec = message({ message_id: "m_spec", from: "alpha_lead", to: "alpha_worker_1", body: "specialist instruction" });
    const sw = swarmFixture([mTeam, mDirect, mOrch, mSpec]);
    const cursors: Record<string, number> = {};

    const consumed = markMailConsumed(sw, "alpha_lead", cursors);

    assert.equal(consumed, 2, "both team-addressed and directly addressed mail are delivered");
    assert.equal(cursors.alpha_lead, 4);
    for (const m of [mTeam, mDirect]) {
      assert.equal(m.consumed_by, "alpha_lead");
      assert.ok(m.consumed_at, "consumed_at must be recorded");
      assert.ok(!Number.isNaN(Date.parse(m.consumed_at!)));
    }
    assert.equal(mOrch.consumed_by, undefined, "orchestrator mail is not the lead's to consume");
    assert.equal(mSpec.consumed_by, undefined, "specialist mail is not the lead's to consume");

    const events = sw.events.filter((e) => e.type === "message_consumed");
    assert.equal(events.length, 2);
    assert.deepEqual(events.map((e) => e.payload.message_id).sort(), ["m_direct", "m_team"]);
    for (const e of events) {
      assert.equal(e.swarm_id, "sw_receipts");
      assert.ok(e.event_id.startsWith("evt_"), "event shape must match coordinator.emit");
      assert.ok(!Number.isNaN(Date.parse(e.timestamp)));
      assert.equal(e.payload.agent_id, "alpha_lead");
      assert.equal(e.payload.from, "alpha_worker_1");
    }
  });

  it("records orchestrator consumption of lead handoffs", () => {
    const mOrch = message({
      message_id: "m_handoff",
      from: "alpha_lead",
      to: "orchestrator",
      channel: "lead_orchestrator",
      subject: "handoff",
      body: "Team alpha handoff: 2/2 accepted.",
    });
    const sw = swarmFixture([mOrch]);
    const cursors: Record<string, number> = {};

    const consumed = markMailConsumed(sw, "sw_receipts_orchestrator", cursors);

    assert.equal(consumed, 1);
    assert.equal(mOrch.consumed_by, "sw_receipts_orchestrator");
    assert.ok(mOrch.consumed_at);
    const events = sw.events.filter((e) => e.type === "message_consumed");
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].payload, {
      message_id: "m_handoff",
      agent_id: "sw_receipts_orchestrator",
      from: "alpha_lead",
    });
  });

  it("never re-stamps or re-emits on later rounds (cursor advance or rewind)", () => {
    const m = message({ message_id: "m_once", from: "alpha_worker_1", to: "team:alpha", body: "status" });
    const sw = swarmFixture([m]);
    const cursors: Record<string, number> = {};

    assert.equal(markMailConsumed(sw, "alpha_lead", cursors), 1);
    const firstStamp = m.consumed_at;
    const eventCount = sw.events.filter((e) => e.type === "message_consumed").length;
    assert.equal(eventCount, 1);

    // Next round: cursor already at the end, nothing new delivered.
    assert.equal(markMailConsumed(sw, "alpha_lead", cursors), 0);
    // Even a rewound cursor must not double-consume already-stamped mail.
    cursors.alpha_lead = 0;
    assert.equal(markMailConsumed(sw, "alpha_lead", cursors), 1);
    assert.equal(m.consumed_by, "alpha_lead");
    assert.equal(m.consumed_at, firstStamp, "consumed_at must not be overwritten");
    assert.equal(sw.events.filter((e) => e.type === "message_consumed").length, eventCount);
  });

  it("leaves messages already consumed by another recipient untouched", () => {
    const m = message({ message_id: "m_pre", from: "alpha_worker_1", to: "alpha_lead", body: "already handled" });
    m.consumed_by = "someone_else";
    m.consumed_at = "2026-01-01T00:00:00.000Z";
    const sw = swarmFixture([m]);

    const consumed = markMailConsumed(sw, "alpha_lead", {});

    assert.equal(consumed, 1, "the message still reached this round's context");
    assert.equal(m.consumed_by, "someone_else", "no double consumption");
    assert.equal(m.consumed_at, "2026-01-01T00:00:00.000Z");
    assert.equal(sw.events.filter((e) => e.type === "message_consumed").length, 0);
  });

  it("viewer derives consumed delivery evidence from reasoning-tier receipts", () => {
    const mTeam = message({ message_id: "m_team", from: "alpha_worker_1", to: "team:alpha", body: "dependency ready" });
    const mOrch = message({
      message_id: "m_handoff",
      from: "alpha_lead",
      to: "orchestrator",
      channel: "lead_orchestrator",
      subject: "handoff",
      body: "handoff body",
    });
    const sw = swarmFixture([mTeam, mOrch]);
    markMailConsumed(sw, "alpha_lead", {});
    markMailConsumed(sw, "sw_receipts_orchestrator", {});

    const derived = derive(sw);
    assert.equal(derived.messages.total, 2);
    assert.equal(derived.messages.consumed, 2);
    assert.equal(derived.messages.consumptionTracked, true);

    const entries = timeline(sw, viewerOptions(sw));
    const messageEntries = entries.filter((e) => e.kind === "message" && e.evidence?.delivery !== undefined);
    assert.equal(messageEntries.length, 2);
    for (const e of messageEntries) {
      assert.equal(e.evidence.delivery, "consumed", "genuinely delivered mail must not render as unconsumed");
      assert.ok(e.evidence.consumed_by);
      assert.ok(e.evidence.consumed_at);
    }
    const consumedEvents = entries.filter((e) => e.evidence?.consumed === true);
    assert.equal(consumedEvents.length, 2, "one message_consumed timeline entry per receipt");
  });
});

// ---------------------------------------------------------------------------
// End-to-end regression through the MCP surface: a specialist message to the
// lead and the lead handoff to the orchestrator must carry consumption
// evidence after a delivered autonomous run (probe A2 counterexample).
// ---------------------------------------------------------------------------

function parseContext(req: NormalizedRequest): Record<string, unknown> {
  const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
  const text = lastUser && lastUser.content[0]?.type === "text" ? lastUser.content[0].text : "";
  const idx = text.indexOf("# CONTEXT (JSON)\n");
  assert.ok(idx !== -1, "decision prompt must carry a JSON context block");
  return JSON.parse(text.slice(idx + "# CONTEXT (JSON)\n".length)) as Record<string, unknown>;
}

function decisionMarker(req: NormalizedRequest): string {
  const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
  const text = lastUser && lastUser.content[0]?.type === "text" ? lastUser.content[0].text : "";
  const match = text.match(/# DECISION REQUEST: (\w+)/);
  return match ? match[1] : "";
}

function specialistObjective(req: NormalizedRequest): string {
  const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
  const text = lastUser && lastUser.content[0]?.type === "text" ? lastUser.content[0].text : "";
  const match = text.match(/# \[L5\] YOUR TASK\n([^\n]+)/);
  return match ? match[1] : "";
}

const RECEIPTS_PROFILE: RoleProfile = {
  profile_id: "receipts_regression",
  domain: "Receipts Regression",
  description: "Minimal profile for reasoning-tier mail consumption evidence.",
  keywords: ["receipts_regression"],
  orchestrator_title: "Test Orchestrator",
  orchestrator_persona: "Coordinates a single test team.",
  team_templates: [
    {
      team_id: "alpha",
      name: "Alpha",
      lead_title: "Alpha Lead",
      lead_persona: "Leads the alpha test team.",
      mandate: "Produce test artifacts and report status.",
      specialists: [
        {
          role_id: "worker",
          title: "Worker",
          persona: "Produces test artifacts.",
          skills: ["testing"],
          typical_tasks: ["produce artifact"],
          outputs: ["artifact"],
          default_count: 2,
          counts: { L: 1 },
        },
      ],
      produces: ["artifact"],
      consumes: [],
      optional: false,
      scale_rule: "2 workers",
    },
  ],
  cross_cutting_teams: [],
  integration_order: ["alpha"],
  acceptance_gates: [{ gate_id: "gate_receipts", owner: "orchestrator", criteria: ["All artifacts accepted"] }],
  min_staffing: {
    S: { min_teams: 1, min_specialists: 1 },
    M: { min_teams: 1, min_specialists: 1 },
    L: { min_teams: 1, min_specialists: 1 },
    XL: { min_teams: 1, min_specialists: 1 },
  },
};

function receiptsMockHandler(messageSent: Set<string>) {
  return async (req: NormalizedRequest, _entry: ModelEntry, ctx: CallContext) => {
    if (ctx.tier === "orchestrator") {
      if (decisionMarker(req) === "PLAN") {
        return { json: { action: "approve_suggested", rationale: "Minimal plan approved." }, usage: FIXED_USAGE };
      }
      const context = parseContext(req);
      const gates = (context.gates as Array<{ gate_id: string }>) ?? [];
      return {
        json: {
          action: "deliver",
          gate_results: gates.map((g) => ({ gate_id: g.gate_id, passed: true })),
          summary: "Receipts regression delivered.",
          rationale: "All tasks accepted.",
        },
        usage: FIXED_USAGE,
      };
    }
    if (ctx.tier === "team_lead") {
      const marker = decisionMarker(req);
      const context = parseContext(req);
      if (marker === "REVIEW") {
        return { json: { verdict: "accept", feedback: [], rationale: "Meets criteria." }, usage: FIXED_USAGE };
      }
      const round = Number(context.round ?? 1);
      if (round > 1 || context.blocked_tasks !== undefined) {
        return { json: { action: "complete", rationale: "Mailbox consumed; no remaining work." }, usage: FIXED_USAGE };
      }
      const specialists = context.specialists as Array<{ agent_id: string; role_id: string }>;
      const tasks = specialists.map((s, i) => ({
        specialist_role: s.role_id,
        agent_id: s.agent_id,
        objective: i === 0 ? "Produce artifact and report status [SEND_MESSAGE]" : `Produce artifact ${i}`,
        output_spec: "JSON artifact",
        acceptance: ["Artifact present"],
      }));
      return { json: { action: "dispatch_tasks", tasks, rationale: "One narrow task per specialist." }, usage: FIXED_USAGE };
    }
    // specialist
    const objective = specialistObjective(req);
    if (objective.includes("[SEND_MESSAGE]") && !messageSent.has(objective)) {
      messageSent.add(objective);
      return {
        text: "",
        tool_calls: [
          {
            id: "tc_receipt_1",
            name: "swarm_message",
            input: { to: "lead", body: "RECEIPT_MARKER: alpha specialist reporting status", subject: "status" },
          },
        ],
        stop_reason: "tool_use",
        usage: FIXED_USAGE,
      };
    }
    const envelope = {
      status: "complete",
      deliverable: { marker: `ARTIFACT:${objective}` },
      assumptions: [],
      needs: [],
      self_check: { passed: true, notes: "ok" },
    };
    return { text: JSON.stringify(envelope), json: envelope, usage: FIXED_USAGE };
  };
}

async function connectedClient(registry: ReturnType<typeof createDefaultAdapterRegistry>["registry"]) {
  const { server, coordinator } = createBuildingBlocksServer({ adapters: registry });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "receipts-test", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server, coordinator };
}

function toolJson(res: { content: unknown; isError?: boolean }): Record<string, unknown> {
  const content = res.content as Array<{ text: string }>;
  return JSON.parse(content[0].text) as Record<string, unknown>;
}

async function runReceiptsSwarm() {
  const { registry } = createDefaultAdapterRegistry();
  const mock = new MockAdapter("mock", receiptsMockHandler(new Set()));
  registry.register(mock);
  const { client, server, coordinator } = await connectedClient(registry);
  coordinator.profiles.register(RECEIPTS_PROFILE);
  const res = await client.callTool({
    name: "swarm_run_autonomous",
    arguments: {
      request: "receipts_regression produce artifacts and report status",
      profile_hint: "receipts_regression",
      complexity: "L",
      models: { "mock-fast": { provider: "mock", model: "mock-fast", cost_tier: 1, tags: ["general"] } },
      model_bindings: { tiers: { orchestrator: "mock-fast", team_lead: "mock-fast", specialist: "mock-fast" } },
      skip_validation_pings: true,
    },
  });
  assert.ok(!res.isError, `autonomous run failed: ${JSON.stringify(res.content)}`);
  const data = toolJson(res);
  assert.equal(data.status, "delivered");
  const sw = coordinator.getSwarm(String(data.swarm_id));
  return { client, server, coordinator, sw };
}

describe("End-to-end consumption receipts through MCP (probe A2 regression)", () => {
  it("lead and orchestrator deliveries carry consumed_by/consumed_at and message_consumed evidence", async () => {
    const { client, server, sw } = await runReceiptsSwarm();
    try {
      const lead = sw.teams.alpha.lead;
      const orchestrator = sw.orchestrator!;

      // Specialist -> lead message was functionally consumed in a follow-up.
      const marker = sw.blackboard.messages.find((m) => m.body.includes("RECEIPT_MARKER"));
      assert.ok(marker, "specialist message recorded");
      assert.equal(marker!.to, lead.agent_id);
      assert.ok(
        sw.events.some((e) => e.type === "autonomy_lead_round" && (e.payload as { team_id: string }).team_id === "alpha"),
        "lead follow-up reasoning round fired"
      );
      assert.equal(marker!.consumed_by, lead.agent_id, "lead consumption must be recorded, not cursor-only");
      assert.ok(marker!.consumed_at);

      // Lead -> orchestrator handoff consumed at integration.
      const handoff = sw.blackboard.messages.find((m) => m.subject === "handoff");
      assert.ok(handoff, "lead handoff recorded");
      assert.equal(handoff!.to, orchestrator.agent_id);
      assert.equal(handoff!.consumed_by, orchestrator.agent_id);
      assert.ok(handoff!.consumed_at);

      // Exactly one message_consumed event per consumed message, with the
      // coordinator's payload shape (message_id, agent_id, from).
      const consumedEvents = sw.events.filter((e) => e.type === "message_consumed");
      const byMessage = new Map<string, number>();
      for (const e of consumedEvents) {
        const id = String(e.payload.message_id);
        byMessage.set(id, (byMessage.get(id) ?? 0) + 1);
      }
      for (const [id, count] of byMessage) assert.equal(count, 1, `message ${id} consumed more than once`);
      const markerEvent = consumedEvents.find((e) => e.payload.message_id === marker!.message_id);
      assert.ok(markerEvent, "message_consumed event for the lead receipt");
      assert.equal(markerEvent!.payload.agent_id, lead.agent_id);
      assert.equal(markerEvent!.payload.from, marker!.from);
      const handoffEvent = consumedEvents.find((e) => e.payload.message_id === handoff!.message_id);
      assert.ok(handoffEvent, "message_consumed event for the orchestrator receipt");
      assert.equal(handoffEvent!.payload.agent_id, orchestrator.agent_id);

      // Every message addressed to a reasoning tier has delivery evidence.
      for (const m of sw.blackboard.messages) {
        const addressedToReasoning =
          m.to === lead.agent_id || m.to === orchestrator.agent_id || m.to === "orchestrator" || m.to === "team:alpha";
        if (addressedToReasoning) {
          assert.ok(m.consumed_by, `delivered message ${m.message_id} renders as unconsumed without evidence`);
          assert.ok(m.consumed_at);
        }
      }

      // Cursors still advance (exactly-once delivery semantics preserved).
      const state = sw.blackboard.kv.autonomy as { mailbox_cursors: Record<string, number> };
      assert.equal(state.mailbox_cursors[orchestrator.agent_id], sw.blackboard.messages.length);
      const markerIndex = sw.blackboard.messages.indexOf(marker!);
      assert.ok(state.mailbox_cursors[lead.agent_id] > markerIndex);

      // The real run record renders as consumed in the viewer.
      const derived = derive(sw);
      assert.equal(derived.messages.consumptionTracked, true);
      assert.equal(
        derived.messages.consumed,
        sw.blackboard.messages.filter((m) => m.consumed_by).length
      );
      assert.ok(derived.messages.consumed >= 2);
      const entries = timeline(sw, viewerOptions(sw));
      const markerEntry = entries.find((e) => e.type === "Message" && e.evidence?.message_id === marker!.message_id);
      assert.ok(markerEntry);
      assert.equal(markerEntry!.evidence.delivery, "consumed");
      const handoffEntry = entries.find((e) => e.type === "Message" && e.evidence?.message_id === handoff!.message_id);
      assert.ok(handoffEntry);
      assert.equal(handoffEntry!.evidence.delivery, "consumed");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// server.ts wiring: retry_interrupted is an explicit opt-in on the
// swarm_run_autonomous schema, forwarded to the autonomous options.
// ---------------------------------------------------------------------------

describe("swarm_run_autonomous retry_interrupted opt-in wiring", () => {
  it("exposes retry_interrupted as an optional boolean in the tool schema", async () => {
    const { registry } = createDefaultAdapterRegistry();
    const { client, server } = await connectedClient(registry);
    try {
      const tools = await client.listTools();
      const tool = tools.tools.find((t) => t.name === "swarm_run_autonomous");
      assert.ok(tool, "swarm_run_autonomous must be registered");
      const schema = tool!.inputSchema as { properties: Record<string, { type?: string }>; required?: string[] };
      assert.equal(schema.properties.retry_interrupted?.type, "boolean");
      assert.ok(!(schema.required ?? []).includes("retry_interrupted"), "opt-in must stay optional");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("accepts and forwards an explicit retry_interrupted on continue runs", async () => {
    const { client, server, sw } = await runReceiptsSwarm();
    try {
      // A delivered run short-circuits continue regardless of recovery flags,
      // so this verifies schema acceptance + forwarding without depending on
      // the autonomy workstream's recovery semantics.
      for (const flag of [true, false]) {
        const res = await client.callTool({
          name: "swarm_run_autonomous",
          arguments: { swarm_id: sw.swarm_id, retry_interrupted: flag },
        });
        assert.ok(!res.isError, `continue with retry_interrupted=${flag} failed: ${JSON.stringify(res.content)}`);
        assert.equal(toolJson(res).status, "delivered");
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});
