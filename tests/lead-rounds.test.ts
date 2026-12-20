/**
 * Lead-round numbering regressions for the autonomous runtime.
 *
 * leadContext used to report `(state.lead_rounds[teamId] ?? 0) + 1` while the
 * follow-up loop incremented state.lead_rounds BEFORE building the context —
 * the same off-by-one the INTEGRATE context had (see final-evidence.test.ts).
 * The lead saw round k+1 while the persisted counter and the emitted
 * autonomy_lead_round event said k, and the initial decomposition claimed
 * round 1 without recording it.
 *
 * Contract locked in here:
 * - Lead rounds are 1-based and unified: the initial decomposition is round 1
 *   and follow-ups continue 2, 3, ...; the decision context, the emitted
 *   autonomy_lead_round events and the persisted blackboard kv counter agree.
 * - max_lead_rounds still bounds the number of FOLLOW-UP rounds (the initial
 *   decomposition is counted in the counter, not against the cap), including
 *   across rework continuations.
 * - A quiet team records round 1 and emits no follow-up event.
 * - Continuing a paused run neither resets nor re-counts settled lead rounds.
 *
 * Offline only: MockAdapter + InMemoryTransport, no network, no live providers.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { MAIL_WINDOW_SIZE } from "../src/swarm/autonomy-runtime.js";
import type {
  AcceptanceGate,
  CallContext,
  ModelEntry,
  NormalizedRequest,
  RoleProfile,
} from "../src/types.js";

const FIXED_USAGE = { input_tokens: 1600, output_tokens: 400 };

// ---------------------------------------------------------------------------
// Prompt helpers (same decision-prompt format the autonomy runtime emits)
// ---------------------------------------------------------------------------

function lastUserText(req: NormalizedRequest): string {
  const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
  return lastUser && lastUser.content[0]?.type === "text" ? lastUser.content[0].text : "";
}

function parseContext(req: NormalizedRequest): Record<string, unknown> {
  const text = lastUserText(req);
  const idx = text.indexOf("# CONTEXT (JSON)\n");
  assert.ok(idx !== -1, "decision prompt must carry a JSON context block");
  return JSON.parse(text.slice(idx + "# CONTEXT (JSON)\n".length)) as Record<string, unknown>;
}

function marker(req: NormalizedRequest): string {
  return lastUserText(req).match(/# DECISION REQUEST: (\w+)/)?.[1] ?? "";
}

// ---------------------------------------------------------------------------
// Mini profile + tier-aware mock
// ---------------------------------------------------------------------------

function miniProfile(gates: AcceptanceGate[]): RoleProfile {
  return {
    profile_id: "lead_rounds_test",
    domain: "Lead Rounds Test",
    description: "Minimal profile for lead-round numbering regressions.",
    keywords: ["lead_rounds_test"],
    orchestrator_title: "Test Orchestrator",
    orchestrator_persona: "Coordinates a single test team.",
    team_templates: [
      {
        team_id: "alpha",
        name: "Alpha",
        lead_title: "Alpha Lead",
        lead_persona: "Leads the alpha test team.",
        mandate: "Produce test artifacts.",
        specialists: [
          { role_id: "worker", title: "Worker", persona: "Produces test artifacts.", skills: ["testing"], typical_tasks: ["produce artifact"], outputs: ["artifact"], default_count: 1 },
        ],
        produces: ["artifact"],
        consumes: [],
        optional: false,
        scale_rule: "1 worker",
      },
    ],
    cross_cutting_teams: [],
    integration_order: ["alpha"],
    acceptance_gates: gates,
    min_staffing: {
      S: { min_teams: 1, min_specialists: 1 },
      M: { min_teams: 1, min_specialists: 1 },
      L: { min_teams: 1, min_specialists: 1 },
      XL: { min_teams: 1, min_specialists: 1 },
    },
  };
}

const AUTO_GATE: AcceptanceGate = { gate_id: "gate_auto", owner: "orchestrator", criteria: ["All artifacts accepted"] };
const HUMAN_GATE: AcceptanceGate = { gate_id: "gate_human", owner: "orchestrator", requires_human: true, criteria: ["Human sign-off before release"] };

interface HandlerOpts {
  /** Specialist reports this many status messages to the lead on execution. */
  specialistMessages?: number;
  integration?: (context: Record<string, unknown>) => Record<string, unknown>;
}

function deliverAllGates(context: Record<string, unknown>): Record<string, unknown> {
  const gates = (context.gates as Array<{ gate_id: string }>) ?? [];
  return {
    action: "deliver",
    gate_results: gates.map((g) => ({ gate_id: g.gate_id, passed: true, notes: "Evidence verified." })),
    summary: "Ready to deliver.",
    rationale: "All work accepted.",
  };
}

function leadRoundsHandler(
  coordinator: ReturnType<typeof createBuildingBlocksServer>["coordinator"],
  opts: HandlerOpts,
  sent: Set<string>
) {
  return async (req: NormalizedRequest, _entry: ModelEntry, ctx: CallContext) => {
    if (ctx.tier === "orchestrator") {
      if (marker(req) === "PLAN") {
        return { json: { action: "approve_suggested", rationale: "Minimal plan approved." }, usage: FIXED_USAGE };
      }
      return { json: (opts.integration ?? deliverAllGates)(parseContext(req)), usage: FIXED_USAGE };
    }
    if (ctx.tier === "team_lead") {
      if (marker(req) === "REVIEW") {
        return { json: { verdict: "accept", feedback: [], rationale: "Meets criteria." }, usage: FIXED_USAGE };
      }
      const context = parseContext(req);
      const isFollowUp = context.blocked_tasks !== undefined || Number(context.round ?? 1) > 1;
      if (isFollowUp && !context.required_rework) {
        return { json: { action: "complete", rationale: "Mailbox consumed; no remaining work." }, usage: FIXED_USAGE };
      }
      const specialist = (context.specialists as Array<{ agent_id: string; role_id: string }>)[0];
      const objective = context.required_rework ?? (opts.specialistMessages ? "Produce artifact and report status [SEND_MANY]" : "Produce the artifact");
      return {
        json: {
          action: "dispatch_tasks",
          tasks: [{ specialist_role: specialist.role_id, agent_id: specialist.agent_id, objective, output_spec: "JSON artifact", acceptance: ["Artifact present"] }],
          rationale: "One narrow task.",
        },
        usage: FIXED_USAGE,
      };
    }
    // specialist
    const objective = lastUserText(req).match(/# \[L5\] YOUR TASK\n([^\n]+)/)?.[1] ?? "";
    if (objective.includes("[SEND_MANY]") && !sent.has(objective)) {
      sent.add(objective);
      for (let i = 0; i < (opts.specialistMessages ?? 0); i++) {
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

async function setup(opts: HandlerOpts = {}, gates: AcceptanceGate[] = [AUTO_GATE]) {
  const { registry } = createDefaultAdapterRegistry();
  const { server, coordinator } = createBuildingBlocksServer({ adapters: registry });
  const mock = new MockAdapter("mock", leadRoundsHandler(coordinator, opts, new Set()));
  registry.register(mock);
  coordinator.profiles.register(miniProfile(gates));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "lead-rounds-test", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server, coordinator, mock };
}

function toolJson(res: unknown): Record<string, unknown> {
  const r = res as { content?: Array<{ text: string }>; isError?: boolean };
  assert.ok(!r.isError, `tool errored: ${JSON.stringify(r.content)}`);
  assert.ok(Array.isArray(r.content), "tool result must carry text content");
  return JSON.parse(r.content[0].text) as Record<string, unknown>;
}

const NEW_RUN = {
  request: "lead_rounds_test produce artifacts and report status",
  profile_hint: "lead_rounds_test",
  complexity: "S",
  models: { "mock-fast": { provider: "mock", model: "mock-fast", cost_tier: 1, tags: ["general"] } },
  model_bindings: { tiers: { orchestrator: "mock-fast", team_lead: "mock-fast", specialist: "mock-fast" } },
  skip_validation_pings: true,
  budgets: { token_budget_total: 200000, cost_ceiling: 1000 },
  limits: { max_review_rounds: 3, timeout_seconds_per_task: 30 },
};

const decomposeContexts = (mock: MockAdapter) =>
  mock.calls
    .filter((c) => c.ctx.tier === "team_lead" && marker(c.req) === "DECOMPOSE")
    .map((c) => parseContext(c.req));

const followUpRounds = (sw: { events: Array<{ type: string; payload: unknown }> }) =>
  sw.events
    .filter((e) => e.type === "autonomy_lead_round")
    .map((e) => (e.payload as { round: number }).round);

const leadRoundCounter = (sw: { blackboard: { kv: Record<string, unknown> } }) =>
  (sw.blackboard.kv.autonomy as { lead_rounds: Record<string, number> }).lead_rounds;

// ---------------------------------------------------------------------------
// 1. Unified 1-based numbering: context == events == persisted counter
// ---------------------------------------------------------------------------

describe("Lead rounds are 1-based and consistent across context, events and state", () => {
  it("initial decomposition is round 1; follow-ups continue 2, 3 and all three records agree", async () => {
    const { client, server, coordinator, mock } = await setup({ specialistMessages: 25 });
    try {
      const data = toolJson(await client.callTool({ name: "swarm_run_autonomous", arguments: NEW_RUN }));
      assert.equal(data.status, "delivered", `run failed: ${JSON.stringify(data.notes)}`);

      // 25 status messages drain over two 20-message follow-up windows.
      const contexts = decomposeContexts(mock);
      assert.equal(contexts.length, 3, "initial decomposition + two bounded follow-ups");
      assert.deepEqual(
        contexts.map((c) => c.round),
        [1, 2, 3],
        "lead rounds start at 1 and continue without gaps or repeats"
      );
      assert.equal(contexts[0].blocked_tasks, undefined, "the initial decomposition is not a follow-up");
      assert.ok(contexts.slice(1).every((c) => c.blocked_tasks !== undefined), "follow-ups carry blocked_tasks");

      const sw = coordinator.getSwarm(String(data.swarm_id));
      assert.deepEqual(
        followUpRounds(sw),
        [2, 3],
        "emitted follow-up rounds must match the context rounds (old off-by-one emitted k while the context showed k+1)"
      );
      assert.ok(
        sw.events.filter((e) => e.type === "autonomy_lead_round").every((e) => (e.payload as { team_id: string }).team_id === "alpha")
      );
      assert.equal(sw.events.filter((e) => e.type === "autonomy_lead_decomposed").length, 1, "one initial decomposition");
      assert.equal(leadRoundCounter(sw).alpha, 3, "persisted counter agrees with the last context/event round");

      const overflow = sw.blackboard.messages.filter((m) => m.body.startsWith("OVERFLOW:"));
      assert.equal(overflow.length, 25);
      assert.ok(
        overflow.every((m) => m.consumed_by === sw.teams.alpha.lead!.agent_id),
        "every overflow message consumed exactly by the lead"
      );
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("a team with no mail or blocked tasks records round 1 and emits no follow-up", async () => {
    const { client, server, coordinator, mock } = await setup();
    try {
      const data = toolJson(await client.callTool({ name: "swarm_run_autonomous", arguments: NEW_RUN }));
      assert.equal(data.status, "delivered", `run failed: ${JSON.stringify(data.notes)}`);

      const contexts = decomposeContexts(mock);
      assert.equal(contexts.length, 1, "no follow-up without mail or blocked tasks");
      assert.equal(contexts[0].round, 1);
      assert.equal(contexts[0].blocked_tasks, undefined);

      const sw = coordinator.getSwarm(String(data.swarm_id));
      assert.deepEqual(followUpRounds(sw), [], "no follow-up event for a quiet team");
      assert.equal(leadRoundCounter(sw).alpha, 1, "the initial decomposition is persisted as round 1");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. max_lead_rounds still caps FOLLOW-UP rounds
// ---------------------------------------------------------------------------

describe("max_lead_rounds bounds follow-up rounds, not total lead rounds", () => {
  it("max_lead_rounds: 2 allows exactly two follow-ups (rounds 2 and 3) and leaves overflow pending", async () => {
    const { client, server, coordinator, mock } = await setup({ specialistMessages: 60 });
    try {
      const data = toolJson(
        await client.callTool({ name: "swarm_run_autonomous", arguments: { ...NEW_RUN, max_lead_rounds: 2 } })
      );
      assert.equal(data.status, "delivered", `run failed: ${JSON.stringify(data.notes)}`);

      const contexts = decomposeContexts(mock);
      assert.deepEqual(contexts.map((c) => c.round), [1, 2, 3], "round 1 decomposition + exactly 2 follow-ups");

      const sw = coordinator.getSwarm(String(data.swarm_id));
      assert.deepEqual(followUpRounds(sw), [2, 3]);
      assert.equal(leadRoundCounter(sw).alpha, 3);

      const overflow = sw.blackboard.messages.filter((m) => m.body.startsWith("OVERFLOW:"));
      const consumed = overflow.filter((m) => m.consumed_by).length;
      assert.equal(consumed, 2 * MAIL_WINDOW_SIZE, "two follow-up windows consumed");
      assert.equal(overflow.length - consumed, 20, "overflow beyond the cap stays pending, not silently acknowledged");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("max_lead_rounds: 1 allows exactly one follow-up (round 2)", async () => {
    const { client, server, coordinator, mock } = await setup({ specialistMessages: 25 });
    try {
      const data = toolJson(
        await client.callTool({ name: "swarm_run_autonomous", arguments: { ...NEW_RUN, max_lead_rounds: 1 } })
      );
      assert.equal(data.status, "delivered", `run failed: ${JSON.stringify(data.notes)}`);

      const contexts = decomposeContexts(mock);
      assert.deepEqual(contexts.map((c) => c.round), [1, 2]);

      const sw = coordinator.getSwarm(String(data.swarm_id));
      assert.deepEqual(followUpRounds(sw), [2]);
      assert.equal(leadRoundCounter(sw).alpha, 2);

      const overflow = sw.blackboard.messages.filter((m) => m.body.startsWith("OVERFLOW:"));
      assert.equal(overflow.filter((m) => m.consumed_by).length, MAIL_WINDOW_SIZE);
      assert.equal(overflow.filter((m) => !m.consumed_by).length, 5, "remaining overflow stays pending");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Rework continuation and resume keep the same counter
// ---------------------------------------------------------------------------

describe("Lead-round counter survives rework and continuation", () => {
  it("a rework follow-up continues the sequence at round 2 instead of resetting", async () => {
    const { client, server, coordinator, mock } = await setup({
      integration: (context) => {
        if (Number(context.integration_round) === 1) {
          return {
            action: "rework",
            rework: [{ team_id: "alpha", instruction: "Double-check the artifact before delivery." }],
            rationale: "One more pass before delivery.",
          };
        }
        return deliverAllGates(context);
      },
    });
    try {
      const data = toolJson(await client.callTool({ name: "swarm_run_autonomous", arguments: NEW_RUN }));
      assert.equal(data.status, "delivered", `run failed: ${JSON.stringify(data.notes)}`);
      assert.equal(data.integration_rounds, 2);
      assert.equal(data.rework_rounds, 1);

      const contexts = decomposeContexts(mock);
      assert.deepEqual(contexts.map((c) => c.round), [1, 2], "rework follow-up is round 2, not a reset to 1");
      assert.ok(contexts[1].blocked_tasks !== undefined, "rework follow-up carries the follow-up context shape");

      const sw = coordinator.getSwarm(String(data.swarm_id));
      assert.deepEqual(followUpRounds(sw), [2], "rework follow-up event matches the context round");
      assert.equal(leadRoundCounter(sw).alpha, 2);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("continuing a human-gate pause neither resets nor re-counts settled lead rounds", async () => {
    const { client, server, coordinator, mock } = await setup({}, [AUTO_GATE, HUMAN_GATE]);
    try {
      const first = toolJson(await client.callTool({ name: "swarm_run_autonomous", arguments: NEW_RUN }));
      assert.equal(first.status, "awaiting_human", `expected human-gate pause: ${JSON.stringify(first.notes)}`);
      const swarmId = String(first.swarm_id);
      const leadCallsBefore = mock.calls.filter((c) => c.ctx.tier === "team_lead").length;
      assert.equal(leadRoundCounter(coordinator.getSwarm(swarmId)).alpha, 1);

      const second = toolJson(
        await client.callTool({
          name: "swarm_run_autonomous",
          arguments: { swarm_id: swarmId, human_gate_results: [{ gate_id: "gate_human", passed: true, notes: "Signed off." }] },
        })
      );
      assert.equal(second.status, "delivered", `continuation failed: ${JSON.stringify(second.notes)}`);

      const leadCallsAfter = mock.calls.filter((c) => c.ctx.tier === "team_lead").length;
      assert.equal(leadCallsAfter, leadCallsBefore, "completed teams are not re-decomposed on continuation");
      assert.equal(leadRoundCounter(coordinator.getSwarm(swarmId)).alpha, 1, "lead rounds neither reset nor re-counted");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
