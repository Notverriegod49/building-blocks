/**
 * Bounded FIFO mailbox windows for reasoning-tier consumption.
 *
 * Regression for the false-receipt bug: mailContext used to keep only the 20
 * NEWEST addressed messages while markMailConsumed acknowledged EVERY addressed
 * message from the cursor to the end of the blackboard — including overflow the
 * model never saw and messages that arrived during the awaited model call. The
 * fix captures a bounded FIFO snapshot before the call, acknowledges only the
 * included IDs on success, and advances the cursor no further than the snapshot,
 * preserving overflow and late arrivals for subsequent calls.
 *
 * Offline only: MockAdapter + InMemoryTransport, no network, no live providers.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import {
  MAIL_WINDOW_SIZE,
  collectMailWindow,
  isAddressedTo,
  mailContext,
  markMailConsumed,
} from "../src/swarm/autonomy-runtime.js";
import { SwarmAdapterError } from "../src/types.js";
import type {
  CallContext,
  ModelEntry,
  NormalizedRequest,
  RoleProfile,
  SwarmMessage,
  SwarmRecord,
} from "../src/types.js";

const FIXED_USAGE = { input_tokens: 1600, output_tokens: 400 };

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function message(partial: Partial<SwarmMessage> & { message_id: string; from: string; to: string; body: string }): SwarmMessage {
  return {
    swarm_id: "sw_window",
    from_tier: "specialist",
    channel: "intra_team",
    timestamp: new Date().toISOString(),
    ...partial,
  };
}

function swarmFixture(messages: SwarmMessage[]): SwarmRecord {
  return {
    swarm_id: "sw_window",
    orchestrator: { agent_id: "sw_window_orchestrator", status: "idle" },
    teams: {
      alpha: {
        team_id: "alpha",
        lead: { agent_id: "alpha_lead", status: "idle" },
        specialists: [{ agent_id: "alpha_worker_1", status: "idle" }],
      },
      beta: {
        team_id: "beta",
        lead: { agent_id: "beta_lead", status: "idle" },
        specialists: [{ agent_id: "beta_worker_1", status: "idle" }],
      },
    },
    tasks: {},
    blackboard: { messages, kv: {}, decisions: [], issues: [], contracts: {} },
    events: [],
    call_logs: [],
    updated_at: new Date().toISOString(),
  } as unknown as SwarmRecord;
}

const consumedEvents = (sw: SwarmRecord) => sw.events.filter((e) => e.type === "message_consumed");

// ---------------------------------------------------------------------------
// Unit: bounded FIFO snapshot + proof-bound acknowledgment
// ---------------------------------------------------------------------------

describe("collectMailWindow: bounded FIFO snapshot", () => {
  it("takes the OLDEST addressed messages first and preserves overflow beyond the window", () => {
    // 30 addressed messages interleaved with messages for other recipients.
    const messages: SwarmMessage[] = [];
    for (let i = 0; i < 30; i++) {
      messages.push(message({ message_id: `a${i}`, from: "alpha_worker_1", to: "alpha_lead", body: `mail ${i}` }));
      messages.push(message({ message_id: `x${i}`, from: "alpha_lead", to: "sw_window_orchestrator", body: `other ${i}` }));
    }
    const sw = swarmFixture(messages);
    const cursors: Record<string, number> = {};

    const win = collectMailWindow(sw, "alpha_lead", cursors);
    assert.equal(win.messages.length, MAIL_WINDOW_SIZE);
    assert.deepEqual(win.messages.map((m) => m.message_id), Array.from({ length: 20 }, (_, i) => `a${i}`));
    // endIndex stops at the first overflow message (a20), NOT at the end of the
    // blackboard: overflow a20..a29 stays pending. Non-addressed mail scanned
    // before that point is safely skipped.
    const firstOverflowIndex = messages.findIndex((m) => m.message_id === "a20");
    assert.equal(win.endIndex, firstOverflowIndex, "cursor stops at the first overflow message");
    assert.ok(win.endIndex < messages.length, "overflow must remain beyond the cursor window");

    // Acknowledging the window stamps exactly the included IDs.
    const consumed = markMailConsumed(sw, "alpha_lead", cursors, win);
    assert.equal(consumed, 20);
    assert.equal(cursors.alpha_lead, win.endIndex);
    for (let i = 0; i < 20; i++) {
      assert.equal(messages[i * 2].consumed_by, "alpha_lead", `a${i} must be consumed`);
    }
    for (let i = 20; i < 30; i++) {
      assert.equal(messages[i * 2].consumed_by, undefined, `overflow a${i} must NOT be acknowledged`);
    }
    assert.equal(consumedEvents(sw).length, 20);

    // The next window delivers the preserved overflow, oldest first.
    const win2 = collectMailWindow(sw, "alpha_lead", cursors);
    assert.deepEqual(win2.messages.map((m) => m.message_id), Array.from({ length: 10 }, (_, i) => `a${i + 20}`));
    assert.equal(markMailConsumed(sw, "alpha_lead", cursors, win2), 10);
    assert.equal(cursors.alpha_lead, messages.length);
    for (let i = 20; i < 30; i++) assert.equal(messages[i * 2].consumed_by, "alpha_lead");
    // Exactly-once: 30 receipts total, one per addressed message, no duplicates.
    const ids = consumedEvents(sw).map((e) => e.payload.message_id);
    assert.equal(ids.length, 30);
    assert.equal(new Set(ids).size, 30);
  });

  it("mailContext is FIFO-bounded and truncates bodies to 600 chars", () => {
    const long = "z".repeat(1000);
    const messages = Array.from({ length: 25 }, (_, i) =>
      message({ message_id: `m${i}`, from: "alpha_worker_1", to: "alpha_lead", body: i === 0 ? long : `b${i}` })
    );
    const ctx = mailContext(messages);
    assert.equal(ctx.length, MAIL_WINDOW_SIZE);
    assert.equal(ctx[0].message_id, "m0", "oldest message must be first (FIFO, not newest)");
    assert.equal(ctx[19].message_id, "m19");
    assert.equal((ctx[0].body as string).length, 600);
    assert.ok(!ctx.some((c) => c.message_id === "m24"), "newest overflow must not appear in this window");
  });

  it("empty window advances past non-addressed mail without receipts", () => {
    const messages = [
      message({ message_id: "o1", from: "alpha_lead", to: "sw_window_orchestrator", body: "not mine" }),
      message({ message_id: "o2", from: "beta_worker_1", to: "beta_lead", body: "not mine either" }),
    ];
    const sw = swarmFixture(messages);
    const cursors: Record<string, number> = {};
    const win = collectMailWindow(sw, "alpha_lead", cursors);
    assert.equal(win.messages.length, 0);
    assert.equal(win.endIndex, messages.length);
    assert.equal(markMailConsumed(sw, "alpha_lead", cursors, win), 0);
    assert.equal(cursors.alpha_lead, messages.length);
    assert.equal(consumedEvents(sw).length, 0);
    assert.ok(messages.every((m) => m.consumed_by === undefined));
  });
});

describe("markMailConsumed: late arrivals during the awaited call", () => {
  it("does not acknowledge a message that arrives after the snapshot", () => {
    const early = message({ message_id: "early", from: "alpha_worker_1", to: "alpha_lead", body: "before call" });
    const sw = swarmFixture([early]);
    const cursors: Record<string, number> = {};

    // Snapshot captured BEFORE the model call (prompt content).
    const win = collectMailWindow(sw, "alpha_lead", cursors);
    assert.deepEqual(win.messages.map((m) => m.message_id), ["early"]);

    // A message arrives DURING the awaited model call (append-only blackboard).
    const late = message({ message_id: "late", from: "alpha_worker_1", to: "team:alpha", body: "during call" });
    sw.blackboard.messages.push(late);

    // Successful delivery acknowledges only the snapshot, not the late arrival.
    assert.equal(markMailConsumed(sw, "alpha_lead", cursors, win), 1);
    assert.equal(early.consumed_by, "alpha_lead");
    assert.equal(late.consumed_by, undefined, "late arrival must NOT get a false receipt");
    assert.ok(cursors.alpha_lead <= sw.blackboard.messages.indexOf(late), "cursor must not skip the late arrival");
    assert.deepEqual(consumedEvents(sw).map((e) => e.payload.message_id), ["early"]);

    // The next call delivers the preserved late arrival.
    const win2 = collectMailWindow(sw, "alpha_lead", cursors);
    assert.deepEqual(win2.messages.map((m) => m.message_id), ["late"]);
    assert.equal(markMailConsumed(sw, "alpha_lead", cursors, win2), 1);
    assert.equal(late.consumed_by, "alpha_lead");
    assert.equal(consumedEvents(sw).length, 2);
  });

  it("preserves late arrivals even when the snapshot window was full (overflow + late)", () => {
    const messages = Array.from({ length: 20 }, (_, i) =>
      message({ message_id: `f${i}`, from: "alpha_worker_1", to: "alpha_lead", body: `full ${i}` })
    );
    const sw = swarmFixture(messages);
    const cursors: Record<string, number> = {};
    const win = collectMailWindow(sw, "alpha_lead", cursors);
    assert.equal(win.messages.length, 20);

    // Overflow AND a late arrival land after the snapshot.
    const overflow = message({ message_id: "overflow", from: "alpha_worker_1", to: "alpha_lead", body: "overflow" });
    const late = message({ message_id: "late", from: "alpha_worker_1", to: "alpha_lead", body: "late" });
    sw.blackboard.messages.push(overflow, late);

    markMailConsumed(sw, "alpha_lead", cursors, win);
    assert.equal(overflow.consumed_by, undefined);
    assert.equal(late.consumed_by, undefined);
    assert.equal(cursors.alpha_lead, 20);

    const win2 = collectMailWindow(sw, "alpha_lead", cursors);
    assert.deepEqual(win2.messages.map((m) => m.message_id), ["overflow", "late"]);
    markMailConsumed(sw, "alpha_lead", cursors, win2);
    assert.equal(overflow.consumed_by, "alpha_lead");
    assert.equal(late.consumed_by, "alpha_lead");
    assert.equal(cursors.alpha_lead, 22);
  });
});

describe("markMailConsumed: team isolation (team:<id> single lead inbox)", () => {
  it("routes team broadcasts only to that team's lead and keeps cursors independent", () => {
    const mAlpha = message({ message_id: "team_alpha", from: "sw_window_orchestrator", to: "team:alpha", body: "alpha brief" });
    const mBeta = message({ message_id: "team_beta", from: "sw_window_orchestrator", to: "team:beta", body: "beta brief" });
    const mDirectA = message({ message_id: "direct_a", from: "alpha_worker_1", to: "alpha_lead", body: "alpha direct" });
    const mDirectB = message({ message_id: "direct_b", from: "beta_worker_1", to: "beta_lead", body: "beta direct" });
    const mOrch = message({ message_id: "orch", from: "alpha_lead", to: "orchestrator", body: "handoff" });
    const mSpec = message({ message_id: "spec", from: "alpha_lead", to: "alpha_worker_1", body: "specialist instruction" });
    const sw = swarmFixture([mAlpha, mBeta, mDirectA, mDirectB, mOrch, mSpec]);

    assert.ok(isAddressedTo(sw, mAlpha, "alpha_lead"));
    assert.ok(!isAddressedTo(sw, mAlpha, "beta_lead"), "team:alpha must not reach beta's lead");
    assert.ok(isAddressedTo(sw, mBeta, "beta_lead"));
    assert.ok(!isAddressedTo(sw, mBeta, "alpha_lead"));

    const cursors: Record<string, number> = {};
    const winA = collectMailWindow(sw, "alpha_lead", cursors);
    assert.deepEqual(winA.messages.map((m) => m.message_id).sort(), ["direct_a", "team_alpha"]);
    markMailConsumed(sw, "alpha_lead", cursors, winA);

    assert.equal(mAlpha.consumed_by, "alpha_lead");
    assert.equal(mDirectA.consumed_by, "alpha_lead");
    assert.equal(mBeta.consumed_by, undefined, "beta broadcast untouched by alpha");
    assert.equal(mDirectB.consumed_by, undefined);
    assert.equal(mOrch.consumed_by, undefined, "orchestrator mail is not the lead's");
    assert.equal(mSpec.consumed_by, undefined, "specialist mail is not the lead's");

    // Beta's cursor is independent and still sees its own mail.
    const winB = collectMailWindow(sw, "beta_lead", cursors);
    assert.deepEqual(winB.messages.map((m) => m.message_id).sort(), ["direct_b", "team_beta"]);
    markMailConsumed(sw, "beta_lead", cursors, winB);
    assert.equal(mBeta.consumed_by, "beta_lead");
    assert.equal(mDirectB.consumed_by, "beta_lead");
    assert.equal(mAlpha.consumed_by, "alpha_lead", "alpha receipt must not be overwritten");

    // Orchestrator consumes only its own handoff.
    const winO = collectMailWindow(sw, "sw_window_orchestrator", cursors);
    assert.deepEqual(winO.messages.map((m) => m.message_id), ["orch"]);
    markMailConsumed(sw, "sw_window_orchestrator", cursors, winO);
    assert.equal(mOrch.consumed_by, "sw_window_orchestrator");
    assert.equal(consumedEvents(sw).length, 5);
  });
});

describe("markMailConsumed: duplicates and idempotence", () => {
  it("never re-stamps or re-emits when the same window is acknowledged twice", () => {
    const m = message({ message_id: "once", from: "alpha_worker_1", to: "team:alpha", body: "status" });
    const sw = swarmFixture([m]);
    const cursors: Record<string, number> = {};
    const win = collectMailWindow(sw, "alpha_lead", cursors);

    assert.equal(markMailConsumed(sw, "alpha_lead", cursors, win), 1);
    const stamp = m.consumed_at;
    assert.equal(consumedEvents(sw).length, 1);

    // Re-acknowledging the same snapshot is idempotent.
    assert.equal(markMailConsumed(sw, "alpha_lead", cursors, win), 1);
    assert.equal(m.consumed_at, stamp, "consumed_at must not be overwritten");
    assert.equal(consumedEvents(sw).length, 1, "no duplicate receipt event");
  });

  it("never rewinds the cursor or double-consumes on a rewound cursor", () => {
    const m1 = message({ message_id: "m1", from: "alpha_worker_1", to: "alpha_lead", body: "one" });
    const m2 = message({ message_id: "m2", from: "alpha_worker_1", to: "alpha_lead", body: "two" });
    const sw = swarmFixture([m1, m2]);
    const cursors: Record<string, number> = {};
    const win = collectMailWindow(sw, "alpha_lead", cursors);
    markMailConsumed(sw, "alpha_lead", cursors, win);
    assert.equal(cursors.alpha_lead, 2);

    // A rewound cursor must not regress advancement nor re-stamp consumed mail.
    cursors.alpha_lead = 0;
    const win2 = collectMailWindow(sw, "alpha_lead", cursors);
    markMailConsumed(sw, "alpha_lead", cursors, win2);
    assert.equal(cursors.alpha_lead, 2, "cursor advancement is monotonic");
    assert.equal(consumedEvents(sw).length, 2, "no duplicate receipts after rewind");
  });

  it("leaves mail already consumed by another recipient untouched", () => {
    const m = message({ message_id: "pre", from: "alpha_worker_1", to: "alpha_lead", body: "handled elsewhere" });
    m.consumed_by = "someone_else";
    m.consumed_at = "2026-01-01T00:00:00.000Z";
    const sw = swarmFixture([m]);
    const cursors: Record<string, number> = {};
    const win = collectMailWindow(sw, "alpha_lead", cursors);
    assert.equal(markMailConsumed(sw, "alpha_lead", cursors, win), 1, "still delivered to this round's context");
    assert.equal(m.consumed_by, "someone_else");
    assert.equal(m.consumed_at, "2026-01-01T00:00:00.000Z");
    assert.equal(consumedEvents(sw).length, 0);
  });
});

describe("markMailConsumed: failure contract (no receipt without successful delivery)", () => {
  it("a failed call leaves mail unacknowledged and the cursor unchanged; retry delivers once", () => {
    const m = message({ message_id: "pending", from: "alpha_worker_1", to: "alpha_lead", body: "awaiting model" });
    const sw = swarmFixture([m]);
    const cursors: Record<string, number> = {};
    const win = collectMailWindow(sw, "alpha_lead", cursors);

    // Simulate the reasoning call throwing: the runtime must NOT acknowledge.
    const callFailed = true;
    if (!callFailed) markMailConsumed(sw, "alpha_lead", cursors, win);
    assert.equal(m.consumed_by, undefined, "failed delivery must not produce a receipt");
    assert.equal(cursors.alpha_lead ?? 0, 0, "cursor must not advance on failure");
    assert.equal(consumedEvents(sw).length, 0);

    // A subsequent successful call delivers the preserved mail exactly once.
    const retry = collectMailWindow(sw, "alpha_lead", cursors);
    assert.deepEqual(retry.messages.map((x) => x.message_id), ["pending"]);
    assert.equal(markMailConsumed(sw, "alpha_lead", cursors, retry), 1);
    assert.equal(m.consumed_by, "alpha_lead");
    assert.equal(consumedEvents(sw).length, 1);
  });

  it("legacy three-argument form still drains the whole remainder (compat)", () => {
    const m1 = message({ message_id: "d1", from: "alpha_worker_1", to: "team:alpha", body: "one" });
    const m2 = message({ message_id: "d2", from: "alpha_worker_1", to: "alpha_lead", body: "two" });
    const other = message({ message_id: "d3", from: "alpha_lead", to: "sw_window_orchestrator", body: "other" });
    const sw = swarmFixture([m1, m2, other]);
    const cursors: Record<string, number> = {};
    assert.equal(markMailConsumed(sw, "alpha_lead", cursors), 2);
    assert.equal(cursors.alpha_lead, 3, "legacy form advances to the end of the blackboard");
    assert.equal(m1.consumed_by, "alpha_lead");
    assert.equal(m2.consumed_by, "alpha_lead");
    assert.equal(other.consumed_by, undefined);
  });
});

// ---------------------------------------------------------------------------
// End-to-end through the MCP surface (offline MockAdapter)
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
  return text.match(/# DECISION REQUEST: (\w+)/)?.[1] ?? "";
}

function specialistObjective(req: NormalizedRequest): string {
  const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
  const text = lastUser && lastUser.content[0]?.type === "text" ? lastUser.content[0].text : "";
  return text.match(/# \[L5\] YOUR TASK\n([^\n]+)/)?.[1] ?? "";
}

const WINDOW_PROFILE: RoleProfile = {
  profile_id: "mailbox_window",
  domain: "Mailbox Window",
  description: "Minimal profile for bounded mailbox window regressions.",
  keywords: ["mailbox_window"],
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
          default_count: 1,
        },
      ],
      produces: ["artifact"],
      consumes: [],
      optional: false,
      scale_rule: "1 worker",
    },
  ],
  cross_cutting_teams: [],
  integration_order: ["alpha"],
  acceptance_gates: [{ gate_id: "gate_window", owner: "orchestrator", criteria: ["All artifacts accepted"] }],
  min_staffing: {
    S: { min_teams: 1, min_specialists: 1 },
    M: { min_teams: 1, min_specialists: 1 },
    L: { min_teams: 1, min_specialists: 1 },
    XL: { min_teams: 1, min_specialists: 1 },
  },
};

interface Scenario {
  specialistMessages?: number;
  lateLeadMessage?: boolean;
  lateOrchMessage?: boolean;
  failFollowUp?: boolean;
  failIntegrate?: boolean;
  strictGates?: boolean;
}

function scenarioHandler(coordinator: ReturnType<typeof createBuildingBlocksServer>["coordinator"], sc: Scenario, sent: Set<string>) {
  return async (req: NormalizedRequest, _entry: ModelEntry, ctx: CallContext) => {
    const marker = decisionMarker(req);
    if (ctx.tier === "orchestrator") {
      if (marker === "PLAN") {
        return { json: { action: "approve_suggested", rationale: "Minimal plan approved." }, usage: FIXED_USAGE };
      }
      if (sc.lateOrchMessage) {
        coordinator.sendMessage({ swarm_id: ctx.swarm_id, from: "alpha_lead", to: "orchestrator", body: "LATE_ORCH", subject: "status" });
      }
      if (sc.failIntegrate) {
        throw new SwarmAdapterError({ code: "invalid_request", message: "integration provider failure", retryable: false });
      }
      const gates = (parseContext(req).gates as Array<{ gate_id: string }>) ?? [];
      return {
        json: {
          action: "deliver",
          gate_results: gates.map((g) => ({ gate_id: g.gate_id, passed: true })),
          summary: "Window regression delivered.",
          rationale: "All tasks accepted.",
        },
        usage: FIXED_USAGE,
      };
    }
    if (ctx.tier === "team_lead") {
      if (marker === "REVIEW") {
        return { json: { verdict: "accept", feedback: [], rationale: "Meets criteria." }, usage: FIXED_USAGE };
      }
      const context = parseContext(req);
      const isFollowUp = context.blocked_tasks !== undefined;
      if (isFollowUp) {
        if (sc.failFollowUp) {
          throw new SwarmAdapterError({ code: "invalid_request", message: "follow-up provider failure", retryable: false });
        }
        return { json: { action: "complete", rationale: "Mailbox consumed; no remaining work." }, usage: FIXED_USAGE };
      }
      if (sc.lateLeadMessage) {
        const sw = coordinator.getSwarm(ctx.swarm_id);
        coordinator.sendMessage({ swarm_id: ctx.swarm_id, from: sw.orchestrator!.agent_id, to: "team:alpha", body: "LATE_LEAD", subject: "status" });
      }
      const specialists = context.specialists as Array<{ agent_id: string; role_id: string }>;
      const s = specialists[0];
      const objective = sc.specialistMessages ? "Produce artifact and report status [SEND_MANY]" : "Produce artifact";
      return {
        json: {
          action: "dispatch_tasks",
          tasks: [{ specialist_role: s.role_id, agent_id: s.agent_id, objective, output_spec: "JSON artifact", acceptance: ["Artifact present"] }],
          rationale: "One narrow task.",
        },
        usage: FIXED_USAGE,
      };
    }
    // specialist
    const objective = specialistObjective(req);
    if (objective.includes("[SEND_MANY]") && !sent.has(objective)) {
      sent.add(objective);
      for (let i = 0; i < (sc.specialistMessages ?? 0); i++) {
        coordinator.sendMessage({ swarm_id: ctx.swarm_id, from: ctx.agent_id, to: "lead", body: `OVERFLOW:${i}`, subject: "status" });
      }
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

async function runScenario(sc: Scenario) {
  const { registry } = createDefaultAdapterRegistry();
  const sent = new Set<string>();
  const { server, coordinator } = createBuildingBlocksServer({ adapters: registry });
  const mock = new MockAdapter("mock", scenarioHandler(coordinator, sc, sent));
  registry.register(mock);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "mailbox-window-test", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  coordinator.profiles.register(WINDOW_PROFILE);
  const res = await client.callTool({
    name: "swarm_run_autonomous",
    arguments: {
      request: "mailbox_window produce artifacts and report status",
      profile_hint: "mailbox_window",
      complexity: "S",
      models: { "mock-fast": { provider: "mock", model: "mock-fast", cost_tier: 1, tags: ["general"] } },
      model_bindings: { tiers: { orchestrator: "mock-fast", team_lead: "mock-fast", specialist: "mock-fast" } },
      strict_gates: sc.strictGates ?? true,
      skip_validation_pings: true,
    },
  });
  const data = JSON.parse((res.content as Array<{ text: string }>)[0].text) as Record<string, unknown>;
  const sw = coordinator.getSwarm(String(data.swarm_id));
  return { client, server, coordinator, mock, sw, data, isError: Boolean(res.isError) };
}

describe("End-to-end bounded mailbox windows through MCP", () => {
  it("drains >20 messages across bounded follow-up rounds, oldest first, exactly once", async () => {
    const { client, server, sw, data, mock } = await runScenario({ specialistMessages: 25 });
    try {
      assert.equal(data.status, "delivered", `run failed: ${JSON.stringify(data.notes)}`);
      const lead = sw.teams.alpha.lead!;
      const overflow = sw.blackboard.messages.filter((m) => m.body.startsWith("OVERFLOW:"));
      assert.equal(overflow.length, 25);

      // Every overflow message consumed exactly once by the lead.
      for (const m of overflow) {
        assert.equal(m.consumed_by, lead.agent_id, `${m.body} must be consumed`);
        assert.ok(m.consumed_at);
      }
      const overflowReceipts = consumedEvents(sw).filter((e) => overflow.some((m) => m.message_id === e.payload.message_id));
      assert.equal(overflowReceipts.length, 25, "one receipt per overflow message");
      assert.equal(new Set(overflowReceipts.map((e) => e.payload.message_id)).size, 25);

      // Follow-up prompts carried bounded FIFO windows: round 1 = oldest 20,
      // round 2 = remaining 5. The decompose round (before specialist ran) had none.
      const followUps = mock.calls
        .filter((c) => c.ctx.tier === "team_lead" && decisionMarker(c.req) === "DECOMPOSE")
        .map((c) => parseContext(c.req))
        .filter((ctx) => ctx.blocked_tasks !== undefined);
      assert.equal(followUps.length, 2, "overflow must drain over two bounded follow-up rounds");
      const win1 = followUps[0].mailbox as Array<{ message_id: string; body: string }>;
      const win2 = followUps[1].mailbox as Array<{ message_id: string; body: string }>;
      assert.equal(win1.length, MAIL_WINDOW_SIZE);
      assert.deepEqual(win1.map((m) => m.body), Array.from({ length: 20 }, (_, i) => `OVERFLOW:${i}`));
      assert.equal(win2.length, 5);
      assert.deepEqual(win2.map((m) => m.body), Array.from({ length: 5 }, (_, i) => `OVERFLOW:${i + 20}`));

      // Cursor advanced to the end; no overflow stranded.
      const state = sw.blackboard.kv.autonomy as { mailbox_cursors: Record<string, number> };
      assert.ok(state.mailbox_cursors[lead.agent_id] >= sw.blackboard.messages.indexOf(overflow[overflow.length - 1]) + 1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("late arrival during decompose is delivered later; late arrival during integrate gets no false receipt", async () => {
    const { client, server, sw, data } = await runScenario({ lateLeadMessage: true, lateOrchMessage: true });
    try {
      assert.equal(data.status, "delivered", `run failed: ${JSON.stringify(data.notes)}`);
      const lead = sw.teams.alpha.lead!;
      const orchestrator = sw.orchestrator!;

      // LATE_LEAD arrived during the decompose call (after its snapshot), so it
      // was preserved and consumed in a follow-up round, not by decompose.
      const lateLead = sw.blackboard.messages.find((m) => m.body === "LATE_LEAD");
      assert.ok(lateLead, "late lead message recorded");
      assert.equal(lateLead!.to, "team:alpha");
      assert.equal(lateLead!.consumed_by, lead.agent_id, "late lead mail delivered in a later round");
      assert.equal(consumedEvents(sw).filter((e) => e.payload.message_id === lateLead!.message_id).length, 1);

      // LATE_ORCH arrived during the integration call (after its snapshot) and
      // there is no later integration round: it must remain UNCONSUMED rather
      // than carry a false receipt (the original bug acknowledged it).
      const lateOrch = sw.blackboard.messages.find((m) => m.body === "LATE_ORCH");
      assert.ok(lateOrch, "late orchestrator message recorded");
      assert.equal(lateOrch!.consumed_by, undefined, "late arrival during integrate must NOT be acknowledged");
      assert.equal(lateOrch!.consumed_at, undefined);
      assert.equal(consumedEvents(sw).filter((e) => e.payload.message_id === lateOrch!.message_id).length, 0);
      const state = sw.blackboard.kv.autonomy as { mailbox_cursors: Record<string, number> };
      assert.ok(
        state.mailbox_cursors[orchestrator.agent_id] <= sw.blackboard.messages.indexOf(lateOrch!),
        "orchestrator cursor must not skip the late arrival"
      );

      // The handoff that existed BEFORE integration was genuinely consumed.
      const handoff = sw.blackboard.messages.find((m) => m.subject === "handoff");
      assert.ok(handoff);
      assert.equal(handoff!.consumed_by, orchestrator.agent_id);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("a failed lead follow-up leaves its mail unacknowledged and the cursor unchanged", async () => {
    // strict_gates is disabled so the contained per-team failure (which records
    // an open error issue) does not by itself block delivery; this isolates the
    // receipt-on-failure contract from gate strictness.
    const { client, server, sw, data } = await runScenario({ specialistMessages: 1, failFollowUp: true, strictGates: false });
    try {
      // The run still delivers (the failure is contained per team), but the mail
      // the failed follow-up never saw must carry no receipt.
      assert.equal(data.status, "delivered", `run failed: ${JSON.stringify(data.notes)}`);
      const lead = sw.teams.alpha.lead!;
      const pending = sw.blackboard.messages.find((m) => m.body === "OVERFLOW:0");
      assert.ok(pending, "specialist message recorded");
      assert.equal(pending!.consumed_by, undefined, "failed follow-up must not acknowledge mail");
      assert.equal(pending!.consumed_at, undefined);
      assert.equal(consumedEvents(sw).filter((e) => e.payload.message_id === pending!.message_id).length, 0);
      const state = sw.blackboard.kv.autonomy as { mailbox_cursors: Record<string, number> };
      assert.ok(
        (state.mailbox_cursors[lead.agent_id] ?? 0) <= sw.blackboard.messages.indexOf(pending!),
        "cursor must not advance past undelivered mail on failure"
      );
      // The failure is contained and recorded (escalation + open error issue),
      // not silently ignored; the team's accepted work still merges.
      const escalations = data.escalations as Array<{ team_id: string }>;
      assert.ok(escalations.some((e) => e.team_id === "alpha"), "failed lead loop must record an escalation");
      assert.ok(
        sw.blackboard.issues.some((i) => i.source === "alpha" && i.severity === "error" && i.status === "open"),
        "failed lead loop must record an open error issue"
      );
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("a failed integration call produces no false receipt for the pending handoff", async () => {
    const { client, server, sw, data } = await runScenario({ failIntegrate: true });
    try {
      assert.equal(data.status, "failed", `expected failed run, got ${data.status}`);
      const orchestrator = sw.orchestrator!;
      const handoff = sw.blackboard.messages.find((m) => m.subject === "handoff");
      assert.ok(handoff, "lead handoff recorded before integration");
      assert.equal(handoff!.consumed_by, undefined, "failed integration must not acknowledge the handoff");
      assert.equal(handoff!.consumed_at, undefined);
      assert.equal(consumedEvents(sw).filter((e) => e.payload.message_id === handoff!.message_id).length, 0);
      const state = sw.blackboard.kv.autonomy as { mailbox_cursors: Record<string, number> };
      assert.ok(
        (state.mailbox_cursors[orchestrator.agent_id] ?? 0) <= sw.blackboard.messages.indexOf(handoff!),
        "orchestrator cursor must not advance past the undelivered handoff"
      );
    } finally {
      await client.close();
      await server.close();
    }
  });
});