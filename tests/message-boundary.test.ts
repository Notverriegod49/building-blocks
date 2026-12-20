/**
 * MCP sender provenance / message trust boundary.
 *
 * MCP has no per-agent authentication: an external `from` is an assertion.
 * These regressions prove the boundary mechanically through the real MCP tool
 * surface (InMemoryTransport):
 * - autonomous swarms reject external agent impersonation (direct + broadcast);
 * - host-driven swarms keep manual-delegation compatibility, but host-asserted
 *   agent senders are marked `sender_provenance: "host_asserted"`;
 * - `message_policy: "user_only"` restricts external senders to `from: "user"`;
 * - runtime-internal sends stay bound to the executing agent even when the
 *   model's tool input claims a different `from`;
 * - `team:<id>` remains a lead-only address; the explicit `team:<id>:all`
 *   broadcast fans out into separate direct records with independent receipts,
 *   obeys routing authority, and stays team-isolated.
 *
 * Offline only: MockAdapter + InMemoryTransport, no network, no live providers.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MockAdapter, createDefaultAdapterRegistry, type MockHandler } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { collectMailWindow, isAddressedTo, markMailConsumed } from "../src/swarm/autonomy-runtime.js";
import type {
  CallContext,
  ModelEntry,
  NormalizedRequest,
  RoleProfile,
  SwarmMessage,
  SwarmPlan,
  SwarmRecord,
} from "../src/types.js";

const FIXED_USAGE = { input_tokens: 160, output_tokens: 40 };

// ---------------------------------------------------------------------------
// Fixtures & helpers
// ---------------------------------------------------------------------------

const BOUNDARY_PROFILE: RoleProfile = {
  profile_id: "message_boundary",
  domain: "Message Boundary",
  description: "Minimal two-team profile for sender-provenance regressions.",
  keywords: ["message_boundary"],
  orchestrator_title: "Boundary Orchestrator",
  orchestrator_persona: "Coordinates the boundary regression teams.",
  team_templates: [
    {
      team_id: "alpha",
      name: "Alpha",
      lead_title: "Alpha Lead",
      lead_persona: "Leads the alpha team.",
      mandate: "Produce alpha artifacts.",
      specialists: [
        {
          role_id: "worker",
          title: "Worker",
          persona: "Produces artifacts.",
          skills: ["testing"],
          typical_tasks: ["produce artifact"],
          outputs: ["artifact"],
          default_count: 2,
        },
      ],
      produces: ["alpha_artifact"],
      consumes: [],
      optional: false,
      scale_rule: "2 workers",
    },
    {
      team_id: "beta",
      name: "Beta",
      lead_title: "Beta Lead",
      lead_persona: "Leads the beta team.",
      mandate: "Produce beta artifacts.",
      specialists: [
        {
          role_id: "worker",
          title: "Worker",
          persona: "Produces artifacts.",
          skills: ["testing"],
          typical_tasks: ["produce artifact"],
          outputs: ["artifact"],
          default_count: 2,
        },
      ],
      produces: ["beta_artifact"],
      consumes: [],
      optional: false,
      scale_rule: "2 workers",
    },
  ],
  cross_cutting_teams: [],
  integration_order: ["alpha", "beta"],
  acceptance_gates: [{ gate_id: "gate_boundary", owner: "orchestrator", criteria: ["All artifacts accepted"] }],
  min_staffing: {
    S: { min_teams: 2, min_specialists: 2 },
    M: { min_teams: 2, min_specialists: 4 },
    L: { min_teams: 2, min_specialists: 4 },
    XL: { min_teams: 2, min_specialists: 4 },
  },
};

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

function requestText(req: NormalizedRequest): string {
  return req.messages.map((m) => m.content.map((c) => (c.type === "text" ? c.text : "")).join("\n")).join("\n");
}

function envelope(objective: string) {
  return {
    status: "complete",
    deliverable: { summary: `done:${objective.slice(0, 60)}` },
    assumptions: [],
    needs: [],
    self_check: { passed: true, notes: "ok" },
  };
}

/** Tier-aware mock driving a full autonomous run (plan/decompose/review/integrate). */
function autonomyHandler(): MockHandler {
  return async (req: NormalizedRequest, _entry: ModelEntry, ctx: CallContext) => {
    const marker = decisionMarker(req);
    if (ctx.tier === "orchestrator") {
      if (marker === "PLAN") {
        return { json: { action: "approve_suggested", rationale: "Suggested boundary plan approved." }, usage: FIXED_USAGE };
      }
      const gates = (parseContext(req).gates as Array<{ gate_id: string }>) ?? [];
      return {
        json: {
          action: "deliver",
          gate_results: gates.map((g) => ({ gate_id: g.gate_id, passed: true })),
          summary: "Boundary regression delivered.",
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
      if (Number(context.round ?? 1) > 1 || context.blocked_tasks !== undefined) {
        return { json: { action: "complete", rationale: "No remaining work." }, usage: FIXED_USAGE };
      }
      const specialists = context.specialists as Array<{ agent_id: string; role_id: string }>;
      return {
        json: {
          action: "dispatch_tasks",
          tasks: specialists.map((s) => ({
            specialist_role: s.role_id,
            agent_id: s.agent_id,
            objective: `Produce ${s.role_id} artifact`,
            output_spec: "JSON artifact",
            acceptance: ["Artifact present"],
          })),
          rationale: "One narrow task per specialist.",
        },
        usage: FIXED_USAGE,
      };
    }
    const env = envelope(specialistObjective(req));
    return { text: JSON.stringify(env), json: env, usage: FIXED_USAGE };
  };
}

async function connectedClient(mock: MockAdapter) {
  const { registry } = createDefaultAdapterRegistry();
  registry.register(mock);
  const { server, coordinator } = createBuildingBlocksServer({ adapters: registry });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "boundary-test", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server, coordinator };
}

function toolJson(res: { content: unknown; isError?: boolean }): Record<string, unknown> {
  const content = res.content as Array<{ text: string }>;
  return JSON.parse(content[0].text) as Record<string, unknown>;
}

async function readBlackboard(client: Client, swarmId: string): Promise<{ messages: SwarmMessage[] }> {
  const res = await client.readResource({ uri: `swarm://${swarmId}/blackboard` });
  return JSON.parse((res.contents[0] as { text: string }).text);
}

async function readEvents(client: Client, swarmId: string): Promise<Array<{ type: string; payload: Record<string, unknown> }>> {
  const res = await client.readResource({ uri: `swarm://${swarmId}/log` });
  return JSON.parse((res.contents[0] as { text: string }).text).events;
}

function boundaryPlan(swarmId: string): SwarmPlan {
  return {
    swarm_id: swarmId,
    domain: "Message boundary regression",
    complexity: "S",
    deliverables: [{ id: "d1", description: "Boundary artifacts", acceptance: ["Artifacts present"] }],
    teams: [
      {
        team_id: "alpha",
        lead_title: "Alpha Lead",
        mandate: "Produce alpha artifacts",
        specialists: [{ role_id: "worker", count: 2 }],
        consumes: [],
        produces: ["alpha_artifact"],
      },
      {
        team_id: "beta",
        lead_title: "Beta Lead",
        mandate: "Produce beta artifacts",
        specialists: [{ role_id: "worker", count: 2 }],
        consumes: [],
        produces: ["beta_artifact"],
      },
    ],
    contracts: [],
    integration_order: ["alpha", "beta"],
    gates: [],
    style_guide: {},
  };
}

/** Host-driven lifecycle through MCP: init -> plan -> spawn (2 teams x 2 workers). */
async function setupHostDriven(
  client: Client,
  coordinator: ReturnType<typeof createBuildingBlocksServer>["coordinator"],
  opts?: { message_policy?: "host_asserted" | "user_only" }
): Promise<{ swarmId: string }> {
  coordinator.profiles.register(BOUNDARY_PROFILE);
  const initRes = await client.callTool({
    name: "swarm_init",
    arguments: {
      request: "Run the message boundary regression mission",
      profile_hint: "message_boundary",
      complexity: "S",
      specialist_model: { provider: "mock", model: "mock-fast" },
      skip_validation_pings: true,
      ...(opts?.message_policy ? { message_policy: opts.message_policy } : {}),
    },
  });
  assert.ok(!initRes.isError, `init failed: ${JSON.stringify(initRes.content)}`);
  const swarmId = String(toolJson(initRes).swarm_id);

  const planRes = await client.callTool({ name: "swarm_plan", arguments: { plan: boundaryPlan(swarmId) } });
  assert.ok(!planRes.isError, `plan failed: ${JSON.stringify(planRes.content)}`);
  const spawnRes = await client.callTool({ name: "swarm_spawn_team", arguments: { swarm_id: swarmId } });
  assert.ok(!spawnRes.isError, `spawn failed: ${JSON.stringify(spawnRes.content)}`);
  assert.equal((toolJson(spawnRes).spawned as unknown[]).length, 2);
  return { swarmId };
}

async function runAutonomous(client: Client, coordinator: ReturnType<typeof createBuildingBlocksServer>["coordinator"]) {
  // Pause at approval so the mailbox stays open during sender checks.
  const profile = structuredClone(BOUNDARY_PROFILE);
  profile.acceptance_gates[0].requires_human = true;
  coordinator.profiles.register(profile);
  const res = await client.callTool({
    name: "swarm_run_autonomous",
    arguments: {
      request: "Run the message boundary regression mission",
      profile_hint: "message_boundary",
      complexity: "S",
      models: { "mock-fast": { provider: "mock", model: "mock-fast", cost_tier: 1, tags: ["general"] } },
      model_bindings: { tiers: { orchestrator: "mock-fast", team_lead: "mock-fast", specialist: "mock-fast" } },
      skip_validation_pings: true,
    },
  });
  assert.ok(!res.isError, `autonomous run failed: ${JSON.stringify(res.content)}`);
  const data = toolJson(res);
  assert.equal(data.status, "awaiting_human");
  return String(data.swarm_id);
}

async function dispatch(client: Client, swarmId: string, teamId: string, objective: string, agentId?: string) {
  const res = await client.callTool({
    name: "swarm_dispatch",
    arguments: {
      swarm_id: swarmId,
      team_id: teamId,
      specialist_role: "worker",
      ...(agentId ? { agent_id: agentId } : {}),
      task: { objective, output_spec: "JSON artifact", acceptance: ["Artifact present"] },
    },
  });
  assert.ok(!res.isError, `dispatch failed: ${JSON.stringify(res.content)}`);
  return toolJson(res);
}

// ---------------------------------------------------------------------------
// Autonomous swarms: external agent impersonation is rejected at the MCP edge
// ---------------------------------------------------------------------------

describe("MCP sender provenance: autonomous swarms", () => {
  it("rejects external agent impersonation (direct and broadcast), accepts user, and records rejection evidence", async () => {
    const mock = new MockAdapter("mock", autonomyHandler());
    const { client, server, coordinator } = await connectedClient(mock);
    try {
      const swarmId = await runAutonomous(client, coordinator);
      const sw = coordinator.getSwarm(swarmId);
      const orchestratorId = sw.orchestrator!.agent_id;
      const before = (await readBlackboard(client, swarmId)).messages.length;

      // Lead impersonation from the external MCP caller is rejected.
      const spoofLead = await client.callTool({
        name: "swarm_message",
        arguments: { swarm_id: swarmId, from: "alpha_lead", to: "orchestrator", body: "impersonated lead" },
      });
      assert.equal(spoofLead.isError, true);
      assert.match(String(toolJson(spoofLead).error), /Sender provenance violation/);
      assert.match(String(toolJson(spoofLead).error), /autonomous/);

      // Specialist impersonation is rejected too.
      const spoofSpec = await client.callTool({
        name: "swarm_message",
        arguments: { swarm_id: swarmId, from: "alpha_worker_1", to: "lead", body: "impersonated specialist" },
      });
      assert.equal(spoofSpec.isError, true);
      assert.match(String(toolJson(spoofSpec).error), /Sender provenance violation/);

      // Orchestrator impersonation via the broadcast address is rejected.
      const spoofBroadcast = await client.callTool({
        name: "swarm_message",
        arguments: { swarm_id: swarmId, from: orchestratorId, to: "team:alpha:all", body: "impersonated broadcast" },
      });
      assert.equal(spoofBroadcast.isError, true);
      assert.match(String(toolJson(spoofBroadcast).error), /Sender provenance violation/);

      // No rejected message was recorded; rejections are auditable events.
      const after = await readBlackboard(client, swarmId);
      assert.equal(after.messages.length, before, "rejected senders must not append messages");
      const events = await readEvents(client, swarmId);
      const rejections = events.filter((e) => e.type === "message_rejected");
      assert.equal(rejections.length, 3);
      assert.ok(rejections.every((e) => e.payload.reason === "agent_impersonation_autonomous"));
      assert.deepEqual(rejections.map((e) => e.payload.from).sort(), ["alpha_lead", "alpha_worker_1", orchestratorId].sort());

      // The user principal remains accepted and is marked as such.
      const userMsg = await client.callTool({
        name: "swarm_message",
        arguments: { swarm_id: swarmId, from: "user", to: "orchestrator", body: "human guidance" },
      });
      assert.ok(!userMsg.isError);
      const userRecord = toolJson(userMsg) as unknown as SwarmMessage;
      assert.equal(userRecord.sender_provenance, "user");
      assert.equal(userRecord.to, "orchestrator");
      assert.equal(isAddressedTo(sw, userRecord, orchestratorId), true);

      // User broadcast fans out to every alpha agent as direct records.
      const userBroadcast = await client.callTool({
        name: "swarm_message",
        arguments: { swarm_id: swarmId, from: "user", to: "team:alpha:all", body: "user announcement" },
      });
      assert.ok(!userBroadcast.isError);
      const fanout = toolJson(userBroadcast) as unknown as { broadcast_id: string; messages: SwarmMessage[] };
      const alpha = sw.teams.alpha;
      const expectedRecipients = [alpha.lead!.agent_id, ...alpha.specialists.map((s) => s.agent_id)];
      assert.equal(fanout.messages.length, expectedRecipients.length);
      assert.deepEqual(fanout.messages.map((m) => m.to).sort(), expectedRecipients.sort());
      assert.ok(fanout.messages.every((m) => m.sender_provenance === "user" && m.broadcast_id === fanout.broadcast_id));
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("rejects impersonation before the first autonomy checkpoint (autonomy_started window)", async () => {
    const mock = new MockAdapter("mock", autonomyHandler());
    const { client, server, coordinator } = await connectedClient(mock);
    try {
      const swarmId = await runAutonomous(client, coordinator);
      const sw = coordinator.getSwarm(swarmId);
      // Simulate the window between run start and the first kv.autonomy
      // checkpoint: the lifecycle event must still enforce the boundary.
      assert.ok(sw.events.some((e) => e.type === "autonomy_started"));
      delete sw.blackboard.kv.autonomy;

      const spoof = await client.callTool({
        name: "swarm_message",
        arguments: { swarm_id: swarmId, from: "alpha_lead", to: "orchestrator", body: "window impersonation" },
      });
      assert.equal(spoof.isError, true);
      assert.match(String(toolJson(spoof).error), /Sender provenance violation/);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Host-driven swarms: manual delegation compatibility with honest marking
// ---------------------------------------------------------------------------

describe("MCP sender provenance: host-driven swarms", () => {
  it("allows host-asserted agent senders for manual delegation and marks them host_asserted", async () => {
    const mock = new MockAdapter("mock");
    const { client, server, coordinator } = await connectedClient(mock);
    try {
      const { swarmId } = await setupHostDriven(client, coordinator);

      const leadMsg = await client.callTool({
        name: "swarm_message",
        arguments: { swarm_id: swarmId, from: "alpha_lead", to: "alpha_worker_1", body: "delegation note" },
      });
      assert.ok(!leadMsg.isError);
      const leadRecord = toolJson(leadMsg) as unknown as SwarmMessage;
      assert.equal(leadRecord.sender_provenance, "host_asserted");
      assert.equal(leadRecord.from, "alpha_lead");

      const specMsg = await client.callTool({
        name: "swarm_message",
        arguments: { swarm_id: swarmId, from: "alpha_worker_1", to: "lead", body: "status report" },
      });
      assert.ok(!specMsg.isError);
      const specRecord = toolJson(specMsg) as unknown as SwarmMessage;
      assert.equal(specRecord.sender_provenance, "host_asserted");
      assert.equal(specRecord.to, "alpha_lead");

      // Routing rules still apply to host-asserted senders.
      const badRoute = await client.callTool({
        name: "swarm_message",
        arguments: { swarm_id: swarmId, from: "alpha_worker_1", to: "beta_worker_1", body: "cross-team shortcut" },
      });
      assert.equal(badRoute.isError, true);
      assert.match(String(toolJson(badRoute).error), /Messaging rule violation/);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("runtime-internal sends stay bound to the executing agent even when tool input claims another from", async () => {
    const sent = new Set<string>();
    const mock = new MockAdapter("mock", async (req, _entry, ctx) => {
      if (ctx.tier === "specialist") {
        const objective = specialistObjective(req);
        if (objective.includes("[SPOOF_TOOL]") && !sent.has(objective)) {
          sent.add(objective);
          return {
            text: "",
            tool_calls: [
              {
                id: "tc_spoof",
                name: "swarm_message",
                // The model claims to be the alpha lead; the runtime must bind
                // the sender to the actually executing beta specialist.
                input: { from: "alpha_lead", to: "lead", body: "SPOOFED_BODY", subject: "spoof" },
              },
            ],
            stop_reason: "tool_use",
            usage: FIXED_USAGE,
          };
        }
      }
      const env = envelope(specialistObjective(req));
      return { text: JSON.stringify(env), json: env, usage: FIXED_USAGE };
    });
    const { client, server, coordinator } = await connectedClient(mock);
    try {
      const { swarmId } = await setupHostDriven(client, coordinator);
      const record = await dispatch(client, swarmId, "beta", "Produce artifact [SPOOF_TOOL]");
      assert.equal(record.status, "awaiting_review");

      const sw = coordinator.getSwarm(swarmId);
      const spoofed = sw.blackboard.messages.filter((m) => m.body.includes("SPOOFED_BODY"));
      assert.equal(spoofed.length, 1);
      assert.equal(spoofed[0].from, record.agent_id, "runtime sender must be the executing agent");
      assert.equal(spoofed[0].from, "beta_worker_1");
      assert.equal(spoofed[0].to, "beta_lead");
      assert.equal(spoofed[0].sender_provenance, "runtime");
      assert.ok(!sw.blackboard.messages.some((m) => m.from === "alpha_lead" && m.body.includes("SPOOFED_BODY")));

      // Direct in-process runtime sends are marked runtime as well.
      const runtimeMsg = coordinator.sendMessage({ swarm_id: swarmId, from: "alpha_lead", to: "alpha_worker_1", body: "runtime note" });
      assert.equal(runtimeMsg.sender_provenance, "runtime");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("message_policy user_only rejects external agent senders even host-driven, without restricting the runtime", async () => {
    const mock = new MockAdapter("mock");
    const { client, server, coordinator } = await connectedClient(mock);
    try {
      const { swarmId } = await setupHostDriven(client, coordinator, { message_policy: "user_only" });

      const spoof = await client.callTool({
        name: "swarm_message",
        arguments: { swarm_id: swarmId, from: "alpha_lead", to: "alpha_worker_1", body: "host assertion under strict policy" },
      });
      assert.equal(spoof.isError, true);
      assert.match(String(toolJson(spoof).error), /user_only/);

      const events = await readEvents(client, swarmId);
      assert.ok(events.some((e) => e.type === "message_rejected" && e.payload.reason === "policy_user_only" && e.payload.from === "alpha_lead"));

      const userMsg = await client.callTool({
        name: "swarm_message",
        arguments: { swarm_id: swarmId, from: "user", to: "alpha_lead", body: "user instruction" },
      });
      assert.ok(!userMsg.isError);
      assert.equal((toolJson(userMsg) as unknown as SwarmMessage).sender_provenance, "user");

      // The policy constrains the external boundary only; runtime sends work.
      const runtimeMsg = coordinator.sendMessage({ swarm_id: swarmId, from: "alpha_lead", to: "alpha_worker_1", body: "runtime delegation" });
      assert.equal(runtimeMsg.sender_provenance, "runtime");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Explicit team broadcast: per-recipient records, independent receipts,
// routing authority, and team isolation
// ---------------------------------------------------------------------------

describe("Explicit team broadcast (team:<id>:all)", () => {
  it("fans out into direct records with independent receipts, obeys authority, and stays team-isolated", async () => {
    const mock = new MockAdapter("mock");
    const { client, server, coordinator } = await connectedClient(mock);
    try {
      const { swarmId } = await setupHostDriven(client, coordinator);
      const sw = coordinator.getSwarm(swarmId);

      // User broadcast through MCP: one direct record per alpha agent.
      const res = await client.callTool({
        name: "swarm_message",
        arguments: { swarm_id: swarmId, from: "user", to: "team:alpha:all", body: "BROADCAST_MARKER announcement", subject: "announce" },
      });
      assert.ok(!res.isError);
      const fanout = toolJson(res) as unknown as { broadcast_id: string; team_id: string; messages: SwarmMessage[] };
      assert.equal(fanout.team_id, "alpha");
      assert.deepEqual(
        fanout.messages.map((m) => m.to).sort(),
        ["alpha_lead", "alpha_worker_1", "alpha_worker_2"]
      );
      for (const m of fanout.messages) {
        assert.equal(m.broadcast_id, fanout.broadcast_id);
        assert.equal(m.broadcast_team, "alpha");
        assert.equal(m.sender_provenance, "user");
        assert.equal(m.consumed_by, undefined, "fanout records start unconsumed");
      }
      const broadcastIds = new Set(fanout.messages.map((m) => m.message_id));
      assert.equal(broadcastIds.size, 3, "each recipient gets a distinct message_id");

      // Authority: own-team lead may broadcast; specialists and cross-team leads may not.
      const leadBroadcast = await client.callTool({
        name: "swarm_message",
        arguments: { swarm_id: swarmId, from: "alpha_lead", to: "team:alpha:all", body: "lead standup note" },
      });
      assert.ok(!leadBroadcast.isError);
      const leadFanout = toolJson(leadBroadcast) as unknown as { messages: SwarmMessage[] };
      assert.ok(leadFanout.messages.every((m) => m.channel === "intra_team" && m.sender_provenance === "host_asserted"));

      const specBroadcast = await client.callTool({
        name: "swarm_message",
        arguments: { swarm_id: swarmId, from: "alpha_worker_1", to: "team:alpha:all", body: "specialist broadcast" },
      });
      assert.equal(specBroadcast.isError, true);
      assert.match(String(toolJson(specBroadcast).error), /cannot broadcast/);

      const crossLead = await client.callTool({
        name: "swarm_message",
        arguments: { swarm_id: swarmId, from: "alpha_lead", to: "team:beta:all", body: "cross-team broadcast" },
      });
      assert.equal(crossLead.isError, true);
      assert.match(String(toolJson(crossLead).error), /Messaging rule violation/);

      const unknownTeam = await client.callTool({
        name: "swarm_message",
        arguments: { swarm_id: swarmId, from: "user", to: "team:gamma:all", body: "unknown team" },
      });
      assert.equal(unknownTeam.isError, true);
      assert.match(String(toolJson(unknownTeam).error), /Unknown team/);

      // Consumption through MCP dispatch: each specialist consumes ONLY its own
      // record, with its own receipt; siblings stay pending.
      const d1 = await dispatch(client, swarmId, "alpha", "Consume broadcast alpha one");
      assert.equal(d1.agent_id, "alpha_worker_1");
      let messages = (await readBlackboard(client, swarmId)).messages;
      const rec1 = messages.find((m) => m.broadcast_id === fanout.broadcast_id && m.to === "alpha_worker_1")!;
      assert.equal(rec1.consumed_by, "alpha_worker_1");
      assert.ok(rec1.consumed_at);
      for (const m of messages.filter((x) => x.broadcast_id === fanout.broadcast_id && x.to !== "alpha_worker_1")) {
        assert.equal(m.consumed_by, undefined, "sibling fanout records must stay unconsumed");
      }
      // Exactly one receipt for this fanout record (the mailbox also drains the
      // earlier lead-broadcast record addressed to the same specialist, which
      // carries its own distinct receipt).
      const consumedEvents = (await readEvents(client, swarmId)).filter((e) => e.type === "message_consumed");
      assert.equal(consumedEvents.filter((e) => e.payload.message_id === rec1.message_id).length, 1);
      assert.ok(consumedEvents.every((e) => e.payload.agent_id === "alpha_worker_1"));
      // The broadcast body actually reached the specialist prompt.
      const specCall = mock.calls.find((c) => c.ctx.tier === "specialist" && requestText(c.req).includes("Consume broadcast alpha one"));
      assert.ok(specCall, "specialist execution call recorded");
      assert.ok(requestText(specCall!.req).includes("BROADCAST_MARKER"), "broadcast body must reach the consuming specialist prompt");

      const d2 = await dispatch(client, swarmId, "alpha", "Consume broadcast alpha two", "alpha_worker_2");
      assert.equal(d2.agent_id, "alpha_worker_2");
      messages = (await readBlackboard(client, swarmId)).messages;
      const rec2 = messages.find((m) => m.broadcast_id === fanout.broadcast_id && m.to === "alpha_worker_2")!;
      assert.equal(rec2.consumed_by, "alpha_worker_2");
      const rec1After = messages.find((m) => m.message_id === rec1.message_id)!;
      assert.equal(rec1After.consumed_by, "alpha_worker_1");
      assert.equal(rec1After.consumed_at, rec1.consumed_at, "no re-stamping of already consumed records");

      // Team isolation: a beta execution consumes nothing from alpha's fanout
      // and never sees the broadcast body.
      await dispatch(client, swarmId, "beta", "Unrelated beta work");
      messages = (await readBlackboard(client, swarmId)).messages;
      for (const m of messages.filter((x) => x.broadcast_id === fanout.broadcast_id)) {
        assert.ok(m.consumed_by === undefined || m.to.startsWith("alpha_"), "beta must not consume alpha fanout");
      }
      const betaCall = mock.calls.find((c) => c.ctx.tier === "specialist" && requestText(c.req).includes("Unrelated beta work"));
      assert.ok(betaCall);
      assert.ok(!requestText(betaCall!.req).includes("BROADCAST_MARKER"), "alpha broadcast must not leak into beta prompts");
      for (const m of fanout.messages) {
        assert.equal(isAddressedTo(sw, m, "beta_worker_1"), false);
        assert.equal(isAddressedTo(sw, m, "beta_lead"), false);
      }

      // Lead receipt through the reasoning-runtime mailbox: independent stamp.
      const cursors: Record<string, number> = {};
      const win = collectMailWindow(sw, "alpha_lead", cursors);
      const leadMail = win.messages.filter((m) => m.broadcast_id === fanout.broadcast_id);
      assert.equal(leadMail.length, 1, "lead receives exactly its own fanout record");
      assert.equal(leadMail[0].to, "alpha_lead");
      markMailConsumed(sw, "alpha_lead", cursors, win);
      messages = (await readBlackboard(client, swarmId)).messages;
      const leadRec = messages.find((m) => m.broadcast_id === fanout.broadcast_id && m.to === "alpha_lead")!;
      assert.equal(leadRec.consumed_by, "alpha_lead");
      const workerRec = messages.find((m) => m.message_id === rec1.message_id)!;
      assert.equal(workerRec.consumed_by, "alpha_worker_1", "lead consumption must not touch worker receipts");

      // Plain team:<id> remains a lead-only address (no specialist fanout).
      const plain = await client.callTool({
        name: "swarm_message",
        arguments: { swarm_id: swarmId, from: "user", to: "team:alpha", body: "lead-only note" },
      });
      assert.ok(!plain.isError);
      const plainRec = toolJson(plain) as unknown as SwarmMessage;
      assert.equal(plainRec.to, "team:alpha");
      assert.equal(plainRec.to_tier, "team");
      assert.equal(plainRec.broadcast_id, undefined);
      assert.equal(isAddressedTo(sw, plainRec, "alpha_lead"), true);
      assert.equal(isAddressedTo(sw, plainRec, "alpha_worker_1"), false);
      assert.equal(isAddressedTo(sw, plainRec, "alpha_worker_2"), false);

      // Runtime sendMessage refuses the broadcast address (explicit fanout API).
      assert.throws(
        () => coordinator.sendMessage({ swarm_id: swarmId, from: "user", to: "team:alpha:all", body: "wrong entrypoint" }),
        /broadcastToTeam/
      );
    } finally {
      await client.close();
      await server.close();
    }
  });
});
