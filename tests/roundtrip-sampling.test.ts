/**
 * Genuine in-memory MCP sampling/createMessage round trips (judge round 2,
 * finding 1: provider-adapter conformance was MockAdapter/stubbed-fetch only).
 *
 * The inherit adapter drives the REAL server -> client sampling request path
 * (server.server.createMessage -> sampling/createMessage over
 * InMemoryTransport), answered by a deterministic local responder registered
 * on a real MCP Client that advertises the sampling capability. No external
 * traffic: global fetch is replaced with a throwing, counting stub for every
 * test, so any accidental HTTP call fails loudly and is asserted absent.
 *
 * Host sampling is the SUBJECT under test here (not a dependency of unrelated
 * runtime tests): the responder is fully deterministic and in-process, so the
 * offline guarantee of AGENTS.md's testing rules still holds.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  CreateMessageRequestSchema,
  type CreateMessageRequest,
  type CreateMessageResult,
} from "@modelcontextprotocol/sdk/types.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { estimateOutputTokens } from "../src/adapters/index.js";
import type { RoleProfile } from "../src/types.js";

const REAL_FETCH = globalThis.fetch;
let fetchAttempts = 0;

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
  fetchAttempts = 0;
});

function forbidExternalTraffic(): void {
  globalThis.fetch = (async () => {
    fetchAttempts += 1;
    throw new Error("External traffic is forbidden in sampling round-trip tests.");
  }) as typeof fetch;
}

const RESPONDER_MODEL = "deterministic-local-responder";

function miniProfile(): RoleProfile {
  return {
    profile_id: "sampling_roundtrip_test",
    domain: "Sampling Round-Trip Test",
    description: "Minimal profile for MCP sampling round-trip tests.",
    keywords: ["sampling_roundtrip_test"],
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
          { role_id: "worker", title: "Worker", persona: "Produces test artifacts.", skills: ["testing"], typical_tasks: ["produce artifact"], outputs: ["artifact"], default_count: 2 },
        ],
        produces: ["artifact"],
        consumes: [],
        optional: false,
        scale_rule: "2 workers",
      },
    ],
    cross_cutting_teams: [],
    integration_order: ["alpha"],
    acceptance_gates: [{ gate_id: "gate_alpha", owner: "orchestrator", criteria: ["All artifacts accepted"] }],
    min_staffing: {
      S: { min_teams: 1, min_specialists: 1 },
      M: { min_teams: 1, min_specialists: 1 },
      L: { min_teams: 1, min_specialists: 1 },
      XL: { min_teams: 1, min_specialists: 1 },
    },
  };
}

function lastUserText(params: CreateMessageRequest["params"]): string {
  const lastUser = [...params.messages].reverse().find((m) => m.role === "user");
  return lastUser && lastUser.content.type === "text" ? lastUser.content.text : "";
}

function decisionMarker(params: CreateMessageRequest["params"]): string {
  return lastUserText(params).match(/# DECISION REQUEST: (\w+)/)?.[1] ?? "";
}

function parseContext(params: CreateMessageRequest["params"]): Record<string, unknown> {
  const text = lastUserText(params);
  const idx = text.indexOf("# CONTEXT (JSON)\n");
  assert.ok(idx !== -1, "decision prompt must carry a JSON context block");
  return JSON.parse(text.slice(idx + "# CONTEXT (JSON)\n".length)) as Record<string, unknown>;
}

function userTexts(params: CreateMessageRequest["params"]): string[] {
  return params.messages.filter((m) => m.role === "user" && m.content.type === "text").map((m) => (m.content as { text: string }).text);
}

/** The L5 task marker survives in the original user message of a repair re-prompt. */
function specialistObjective(params: CreateMessageRequest["params"]): string {
  for (const text of userTexts(params)) {
    const match = text.match(/# \[L5\] YOUR TASK\n([^\n]+)/);
    if (match) return match[1];
  }
  return "";
}

function isRepairPrompt(params: CreateMessageRequest["params"]): boolean {
  return userTexts(params).some((t) => t.includes("failed validation"));
}

function samplingEnvelope(objective: string): string {
  return JSON.stringify({
    status: "complete",
    deliverable: { marker: `SAMPLING_ARTIFACT:${objective}` },
    assumptions: [],
    needs: [],
    self_check: { passed: true, notes: "ok" },
  });
}

interface ResponderOptions {
  /** Return malformed JSON on the first specialist call for objectives containing this marker. */
  repairMarker?: string;
}

/**
 * Deterministic local responder: plays orchestrator/lead/specialist roles from
 * the prompt markers the autonomy runtime emits. Captures every request so
 * tests can assert the exact wire shape the inherit adapter sent.
 */
function makeResponder(opts: ResponderOptions = {}) {
  const requests: Array<CreateMessageRequest["params"]> = [];
  const specialistCalls = new Map<string, number>();
  const handler = async (request: CreateMessageRequest): Promise<CreateMessageResult> => {
    const params = request.params;
    requests.push(params);
    const marker = decisionMarker(params);
    let text: string;
    if (marker === "PLAN") {
      text = JSON.stringify({ action: "approve_suggested", rationale: "Suggested plan approved over sampling." });
    } else if (marker === "DECOMPOSE") {
      const context = parseContext(params);
      const round = Number(context.round ?? 1);
      if (round > 1 || context.blocked_tasks !== undefined) {
        text = JSON.stringify({ action: "complete", rationale: "Nothing further." });
      } else {
        const teamId = String(context.team_id);
        const specialists = context.specialists as Array<{ agent_id: string; role_id: string }>;
        text = JSON.stringify({
          action: "dispatch_tasks",
          tasks: specialists.map((s) => ({
            specialist_role: s.role_id,
            agent_id: s.agent_id,
            objective: `Produce ${s.role_id} artifact for ${teamId}${opts.repairMarker && s === specialists[0] ? ` ${opts.repairMarker}` : ""}`,
            output_spec: "JSON artifact",
            acceptance: ["Artifact present"],
          })),
          rationale: "One narrow task per specialist.",
        });
      }
    } else if (marker === "REVIEW") {
      text = JSON.stringify({ verdict: "accept", feedback: [], rationale: "Meets criteria." });
    } else if (marker === "INTEGRATE") {
      const gates = (parseContext(params).gates as Array<{ gate_id: string }>) ?? [];
      text = JSON.stringify({
        action: "deliver",
        gate_results: gates.map((g) => ({ gate_id: g.gate_id, passed: true, notes: "Evidence verified over sampling." })),
        summary: "Delivered via host sampling.",
        rationale: "All work accepted.",
      });
    } else {
      const objective = specialistObjective(params);
      assert.ok(objective, "specialist prompt must carry the L5 task marker");
      if (isRepairPrompt(params)) {
        text = samplingEnvelope(objective);
      } else {
        const n = (specialistCalls.get(objective) ?? 0) + 1;
        specialistCalls.set(objective, n);
        text = opts.repairMarker && objective.includes(opts.repairMarker) && n === 1 ? "broken {" : samplingEnvelope(objective);
      }
    }
    return { role: "assistant", content: { type: "text", text }, model: RESPONDER_MODEL, stopReason: "endTurn" };
  };
  return { requests, handler };
}

async function connectedSamplingClient(opts: { sampling: boolean; responder?: ReturnType<typeof makeResponder> }) {
  forbidExternalTraffic();
  // No adapter override: the server's defaultBridge wires the inherit adapter
  // to server.server.createMessage, the genuine MCP sampling request path.
  const { server, coordinator } = createBuildingBlocksServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "roundtrip-sampling-test", version: "1.0.0" },
    { capabilities: opts.sampling ? { sampling: {} } : {} }
  );
  if (opts.sampling && opts.responder) {
    client.setRequestHandler(CreateMessageRequestSchema, opts.responder.handler);
  }
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  coordinator.profiles.register(miniProfile());
  return { client, server, coordinator };
}

function toolJson(res: { content: unknown; isError?: boolean }): Record<string, unknown> {
  assert.ok(!res.isError, `tool errored: ${JSON.stringify(res.content)}`);
  return JSON.parse((res.content as Array<{ text: string }>)[0].text) as Record<string, unknown>;
}

const HOST_BINDINGS = {
  models: {},
  model_bindings: { tiers: { orchestrator: "host", team_lead: "host", specialist: "host" } },
  skip_validation_pings: true,
};

async function initPlanSpawn(client: Client): Promise<{ swarmId: string }> {
  const init = toolJson(
    await client.callTool({
      name: "swarm_init",
      arguments: {
        request: "sampling_roundtrip_test produce artifacts",
        profile_hint: "sampling_roundtrip_test",
        complexity: "M",
        ...HOST_BINDINGS,
        budgets: { token_budget_total: 400000, cost_ceiling: 1000 },
      },
    })
  );
  const swarmId = String(init.swarm_id);
  await client.callTool({ name: "swarm_plan", arguments: { plan: init.suggested_plan } });
  await client.callTool({ name: "swarm_spawn_team", arguments: { swarm_id: swarmId } });
  return { swarmId };
}

describe("MCP sampling round trip: single specialist dispatch through the inherit adapter", () => {
  it("createMessage reaches the local responder and the envelope returns through the pipeline", async () => {
    const responder = makeResponder();
    const { client, server, coordinator } = await connectedSamplingClient({ sampling: true, responder });
    try {
      const { swarmId } = await initPlanSpawn(client);
      const sw = coordinator.getSwarm(swarmId);
      const specialist = sw.teams["alpha"].specialists[0];
      const objective = "Produce the sampling round-trip artifact [RT1]";
      const res = await client.callTool({
        name: "swarm_dispatch",
        arguments: {
          swarm_id: swarmId,
          team_id: "alpha",
          agent_id: specialist.agent_id,
          specialist_role: specialist.role_id,
          task: { objective, output_spec: "JSON artifact", acceptance: ["Artifact present"] },
        },
      });
      const task = toolJson(res);
      assert.equal(task.status, "awaiting_review", `dispatch failed: ${JSON.stringify(task.error ?? null)}`);
      assert.equal((task.envelope as { deliverable: { marker: string } }).deliverable.marker, `SAMPLING_ARTIFACT:${objective}`);
      const producedBy = task.produced_by as { alias: string; provider: string; model_used: string };
      assert.equal(producedBy.alias, "host");
      assert.equal(producedBy.provider, "inherit");
      assert.equal(producedBy.model_used, RESPONDER_MODEL);

      // Exactly one genuine sampling/createMessage request carried the prompt.
      assert.equal(responder.requests.length, 1);
      const params = responder.requests[0];
      assert.ok(params.systemPrompt && params.systemPrompt.length > 0, "system prompt must travel as systemPrompt");
      assert.ok(lastUserText(params).includes(objective));
      assert.equal(params.maxTokens, 4096, "wire maxTokens must be clamped to the inherit capability cap");
      assert.equal(params.modelPreferences?.speedPriority, 0.7, "specialist tier sampling preferences");

      // The call log records the inherit provider with estimated usage.
      const updated = coordinator.getSwarm(swarmId);
      assert.equal(updated.call_logs.length, 1);
      const log = updated.call_logs[0];
      assert.equal(log.tier, "specialist");
      assert.equal(log.provider, "inherit");
      assert.equal(log.alias, "host");
      assert.equal(log.usage.estimated, true);
      assert.ok(log.usage.input_tokens > 0 && log.usage.output_tokens > 0);
      assert.equal(fetchAttempts, 0, "no external traffic may occur");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("MCP sampling round trip: fully automatic orchestration across all tiers", () => {
  it("delivers a swarm with every tier call answered by the local responder (no staffing override)", async () => {
    const responder = makeResponder();
    const { client, server, coordinator } = await connectedSamplingClient({ sampling: true, responder });
    try {
      const res = await client.callTool({
        name: "swarm_run_autonomous",
        arguments: {
          request: "sampling_roundtrip_test produce artifacts",
          profile_hint: "sampling_roundtrip_test",
          complexity: "M",
          ...HOST_BINDINGS,
          budgets: { token_budget_total: 400000, cost_ceiling: 1000 },
          limits: { review_batch_size: 1, max_concurrent_specialists: 4, max_review_rounds: 3, token_budget_total: 400000, timeout_seconds_per_task: 30 },
        },
      });
      const data = toolJson(res);
      assert.equal(data.status, "delivered", `run failed: ${JSON.stringify(data.notes)}`);
      // Automatic staffing: no staffing/strict_staffing override was sent; the
      // profile's M plan (1 team, 2 workers) is what the runtime must deliver.
      assert.deepEqual(data.topology, { orchestrators: 1, team_leads: 1, specialists: 2, teams: 1 });
      assert.deepEqual((data.tasks as { by_status: Record<string, number> }).by_status, { accepted: 2 });

      const tiers = data.calls_by_tier as Record<string, number>;
      assert.equal(tiers.orchestrator, 2, "planning + integration over sampling");
      assert.equal(tiers.team_lead, 3, "decompose + two reviews over sampling");
      assert.equal(tiers.specialist, 2);

      const sw = coordinator.getSwarm(String(data.swarm_id));
      assert.ok(sw.call_logs.length > 0);
      for (const log of sw.call_logs) {
        assert.equal(log.provider, "inherit", "every tier call must go through the inherit adapter");
        assert.equal(log.alias, "host");
        assert.equal(log.usage.estimated, true);
      }
      // One provider round trip per logical call: no repairs, no tool loops.
      assert.equal(responder.requests.length, sw.call_logs.length);
      assert.equal(responder.requests.length, data.total_model_calls);
      for (const params of responder.requests) {
        assert.ok(Number.isInteger(params.maxTokens) && params.maxTokens >= 1 && params.maxTokens <= 4096);
      }
      assert.ok(
        responder.requests.some((p) => p.modelPreferences?.intelligencePriority === 0.9),
        "orchestrator/lead reasoning preferences must reach the host"
      );
      assert.ok(
        responder.requests.some((p) => p.modelPreferences?.speedPriority === 0.7),
        "specialist preferences must reach the host"
      );

      const budget = data.budget as { total_tokens: number; token_budget_total: number };
      const loggedTokens = sw.call_logs.reduce((acc, l) => acc + l.usage.input_tokens + l.usage.output_tokens, 0);
      assert.equal(budget.total_tokens, loggedTokens);
      assert.ok(budget.total_tokens > 0 && budget.total_tokens <= budget.token_budget_total);
      const final = data.final as { status: string; gate_results: Array<{ passed: boolean }> };
      assert.equal(final.status, "delivered");
      assert.ok(final.gate_results.length >= 1 && final.gate_results.every((g) => g.passed));
      assert.equal(fetchAttempts, 0, "no external traffic may occur");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("MCP sampling round trip: schema repair re-prompts through createMessage", () => {
  it("accounts both sampling round trips and flags the repair", async () => {
    const responder = makeResponder({ repairMarker: "[REPAIR]" });
    const { client, server, coordinator } = await connectedSamplingClient({ sampling: true, responder });
    try {
      const { swarmId } = await initPlanSpawn(client);
      const sw = coordinator.getSwarm(swarmId);
      const specialist = sw.teams["alpha"].specialists[0];
      const objective = "Produce the repaired artifact [REPAIR]";
      const task = toolJson(
        await client.callTool({
          name: "swarm_dispatch",
          arguments: {
            swarm_id: swarmId,
            team_id: "alpha",
            agent_id: specialist.agent_id,
            specialist_role: specialist.role_id,
            task: { objective, output_spec: "JSON artifact", acceptance: ["Artifact present"] },
          },
        })
      );
      assert.equal(task.status, "awaiting_review", `repaired dispatch failed: ${JSON.stringify(task.error ?? null)}`);
      assert.equal((task.produced_by as { repaired?: boolean }).repaired, true);

      // Two genuine createMessage round trips: malformed output, then the
      // repair re-prompt carrying the exact validation error.
      assert.equal(responder.requests.length, 2);
      const repairParams = responder.requests[1];
      const repairTexts = repairParams.messages.map((m) => (m.content.type === "text" ? m.content.text : ""));
      assert.ok(repairTexts.some((t) => t.includes("broken {")), "repair prompt must include the malformed output");
      assert.ok(
        repairTexts.some((t) => t.includes("failed validation")),
        "repair prompt must include the validation error"
      );
      assert.ok(repairParams.maxTokens >= 1 && repairParams.maxTokens <= 4096);

      const updated = coordinator.getSwarm(swarmId);
      assert.ok(updated.events.some((e) => e.type === "output_repaired" && typeof (e.payload as { first_error?: string }).first_error === "string"));
      assert.equal(updated.call_logs.length, 1, "one reconciled log entry aggregates both round trips");
      const log = updated.call_logs[0];
      const expectedOut = estimateOutputTokens("broken {") + estimateOutputTokens(samplingEnvelope(objective));
      assert.equal(log.usage.output_tokens, expectedOut, "both round trips' output must be accounted");
      assert.ok(log.usage.input_tokens > 0);
      assert.equal(log.usage.estimated, true);
      const budget = coordinator.getBudget(swarmId);
      assert.equal(budget.total_tokens, log.usage.input_tokens + log.usage.output_tokens);
      assert.equal(fetchAttempts, 0, "no external traffic may occur");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("MCP sampling round trip: fail-closed without the sampling capability", () => {
  it("host-bound dispatch fails without contacting any responder, and init warns", async () => {
    const { client, server, coordinator } = await connectedSamplingClient({ sampling: false });
    try {
      const init = toolJson(
        await client.callTool({
          name: "swarm_init",
          arguments: {
            request: "sampling_roundtrip_test produce artifacts",
            profile_hint: "sampling_roundtrip_test",
            complexity: "M",
            ...HOST_BINDINGS,
          },
        })
      );
      const warnings = (init.warnings as string[]) ?? [];
      assert.ok(warnings.some((w) => /sampling/.test(w)), "init must warn about the unavailable host sampling");
      const swarmId = String(init.swarm_id);
      await client.callTool({ name: "swarm_plan", arguments: { plan: init.suggested_plan } });
      await client.callTool({ name: "swarm_spawn_team", arguments: { swarm_id: swarmId } });
      const sw = coordinator.getSwarm(swarmId);
      const specialist = sw.teams["alpha"].specialists[0];
      const task = toolJson(
        await client.callTool({
          name: "swarm_dispatch",
          arguments: {
            swarm_id: swarmId,
            team_id: "alpha",
            agent_id: specialist.agent_id,
            specialist_role: specialist.role_id,
            task: { objective: "Produce an artifact without sampling", output_spec: "JSON artifact", acceptance: ["Artifact present"] },
          },
        })
      );
      assert.equal(task.status, "failed");
      assert.match(String((task.error as { message: string }).message), /No capable model|sampling/i);
      assert.equal(coordinator.getSwarm(swarmId).call_logs.length, 0, "no provider call may be logged");
      assert.equal(fetchAttempts, 0);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
