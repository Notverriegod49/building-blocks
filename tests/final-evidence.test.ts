/**
 * Final-evidence telemetry regressions for the autonomous runtime:
 *
 * 1. The INTEGRATE decision context must report the CURRENT integration round.
 *    integrationLoop increments state.integration_rounds before building the
 *    context, so the old `integration_rounds + 1` field showed the orchestrator
 *    a round number one ahead of the persisted state and the emitted events.
 * 2. `autonomy_completed` must be emitted BEFORE the final checkpoint write so
 *    the saved state carries completion evidence (status + recorded calls).
 *    Emitting after saveAutonomyState left the event unpersisted, so a viewer
 *    reading the checkpoint could never see the run complete.
 *
 * Gate and recovery behavior must stay intact: refused deliveries still consume
 * rounds, failed gates never appear passed in saved evidence, human-gate pauses
 * and interrupted-task pauses persist their own completion status, and a
 * consented retry after resume delivers under the same task ID.
 *
 * Offline only: MockAdapter + InMemoryTransport, no network, no live providers.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import type {
  AcceptanceGate,
  CallContext,
  ModelEntry,
  NormalizedRequest,
  RoleProfile,
  TaskRecord,
} from "../src/types.js";

const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-final-evidence-"));
process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = baseDir;
after(() => {
  fs.rmSync(baseDir, { recursive: true, force: true });
});

const FIXED_USAGE = { input_tokens: 1600, output_tokens: 400 };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const readCheckpoint = (name: string) => JSON.parse(fs.readFileSync(path.join(baseDir, name), "utf-8"));
const writeCheckpoint = (name: string, data: unknown) =>
  fs.writeFileSync(path.join(baseDir, name), JSON.stringify(data, null, 2), "utf-8");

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
    profile_id: "final_evidence_test",
    domain: "Final Evidence Test",
    description: "Minimal profile for final-evidence telemetry regressions.",
    keywords: ["final_evidence_test"],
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

/** Blocks the specialist call mid-execution so a crash checkpoint can be captured. */
interface Gate {
  started: Promise<void>;
  promise: Promise<void>;
  release: () => void;
  signal: () => void;
}

function makeGate(): Gate {
  let release!: () => void;
  let signal!: () => void;
  const promise = new Promise<void>((r) => {
    release = r;
  });
  const started = new Promise<void>((r) => {
    signal = r;
  });
  return { promise, started, release, signal };
}

interface HandlerOpts {
  integration: (context: Record<string, unknown>) => Record<string, unknown>;
  gate?: Gate;
}

function evidenceMockHandler(opts: HandlerOpts) {
  return async (req: NormalizedRequest, _entry: ModelEntry, ctx: CallContext) => {
    if (ctx.tier === "orchestrator") {
      if (marker(req) === "PLAN") {
        return { json: { action: "approve_suggested", rationale: "Minimal plan approved." }, usage: FIXED_USAGE };
      }
      return { json: opts.integration(parseContext(req)), usage: FIXED_USAGE };
    }
    if (ctx.tier === "team_lead") {
      if (marker(req) === "REVIEW") {
        return { json: { verdict: "accept", feedback: [], rationale: "Meets criteria." }, usage: FIXED_USAGE };
      }
      const context = parseContext(req);
      if (Number(context.round ?? 1) > 1 || context.blocked_tasks !== undefined) {
        return { json: { action: "complete", rationale: "Nothing further." }, usage: FIXED_USAGE };
      }
      const specialist = (context.specialists as Array<{ agent_id: string; role_id: string }>)[0];
      return {
        json: {
          action: "dispatch_tasks",
          tasks: [{ specialist_role: specialist.role_id, agent_id: specialist.agent_id, objective: "Produce the final evidence artifact", output_spec: "JSON artifact", acceptance: ["Artifact present"] }],
          rationale: "One narrow task.",
        },
        usage: FIXED_USAGE,
      };
    }
    if (opts.gate) {
      opts.gate.signal();
      await opts.gate.promise;
    }
    const envelope = {
      status: "complete",
      deliverable: { ok: true },
      assumptions: [],
      needs: [],
      self_check: { passed: true, notes: "ok" },
    };
    return { text: JSON.stringify(envelope), json: envelope, usage: FIXED_USAGE };
  };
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

async function setup(opts: HandlerOpts, gates: AcceptanceGate[] = [AUTO_GATE]) {
  const { registry } = createDefaultAdapterRegistry();
  const mock = new MockAdapter("mock", evidenceMockHandler(opts));
  registry.register(mock);
  const { server, coordinator } = createBuildingBlocksServer({ adapters: registry });
  coordinator.profiles.register(miniProfile(gates));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "final-evidence-test", version: "1.0.0" }, { capabilities: {} });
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
  request: "final_evidence_test produce the artifact and deliver with evidence",
  profile_hint: "final_evidence_test",
  complexity: "S",
  models: { "mock-fast": { provider: "mock", model: "mock-fast", cost_tier: 1, tags: ["general"] } },
  model_bindings: { tiers: { orchestrator: "mock-fast", team_lead: "mock-fast", specialist: "mock-fast" } },
  skip_validation_pings: true,
  budgets: { token_budget_total: 200000, cost_ceiling: 1000 },
  limits: { max_review_rounds: 3, timeout_seconds_per_task: 30 },
};

interface AutonomyKv {
  status: string;
  integration_rounds: number;
  last_gate_results?: Array<{ gate_id: string; passed: boolean }>;
}

const completionEvents = (cp: { events: Array<{ type: string; payload: Record<string, unknown> }> }) =>
  cp.events.filter((e) => e.type === "autonomy_completed");

const autonomyKv = (cp: { blackboard: { kv: Record<string, unknown> } }) => cp.blackboard.kv.autonomy as AutonomyKv;

// ---------------------------------------------------------------------------
// 1. Visible integration round number
// ---------------------------------------------------------------------------

describe("Integration context reports the actual round number", () => {
  it("refused round 1 then passing round 2: context, events and result agree on 1 and 2", async () => {
    // Key the scripted refusal on the CONTEXT round number: with the old
    // off-by-one the first call would see round 2 and deliver immediately,
    // so this handler alone exposes the defect.
    const { client, server, coordinator, mock } = await setup({
      integration: (context) => {
        const gates = (context.gates as Array<{ gate_id: string }>) ?? [];
        const firstRound = Number(context.integration_round) === 1;
        return {
          action: "deliver",
          gate_results: gates.map((g) => ({
            gate_id: g.gate_id,
            passed: firstRound ? g.gate_id !== "gate_auto" : true,
            notes: firstRound && g.gate_id === "gate_auto" ? "First-pass evidence incomplete." : "Evidence verified.",
          })),
          summary: "Evidence package.",
          rationale: firstRound ? "Attempting delivery with incomplete evidence." : "All work accepted.",
        };
      },
    });
    try {
      const data = toolJson(
        await client.callTool({ name: "swarm_run_autonomous", arguments: { ...NEW_RUN, max_integration_rounds: 3 } })
      );
      assert.equal(data.status, "delivered", `run failed: ${JSON.stringify(data.notes)}`);
      assert.equal(data.integration_rounds, 2, "refusal consumed round 1; delivery happened in round 2");

      const integrateContexts = mock.calls
        .filter((c) => c.ctx.tier === "orchestrator" && marker(c.req) === "INTEGRATE")
        .map((c) => parseContext(c.req));
      assert.equal(integrateContexts.length, 2, "exactly two integration rounds");
      assert.deepEqual(
        integrateContexts.map((c) => c.integration_round),
        [1, 2],
        "context must show the current round, not round+1"
      );
      assert.deepEqual(
        integrateContexts.map((c) => c.rounds_left),
        [2, 1],
        "rounds_left counts the rounds remaining after the current one"
      );

      const sw = coordinator.getSwarm(String(data.swarm_id));
      const decisionRounds = sw.events
        .filter((e) => e.type === "autonomy_integration_decision")
        .map((e) => (e.payload as { round: number }).round);
      assert.deepEqual(decisionRounds, [1, 2], "emitted decision rounds must match the context rounds");
      const refused = sw.events.find((e) => e.type === "autonomy_delivery_refused");
      assert.ok(refused, "round 1 refusal recorded");
      assert.equal((refused!.payload as { round: number }).round, 1);
      assert.deepEqual((refused!.payload as { failed_gates: string[] }).failed_gates, ["gate_auto"]);
      assert.ok((data.final as { gate_results: Array<{ passed: boolean }> }).gate_results.every((g) => g.passed));
    } finally {
      await client.close();
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Final checkpoint carries autonomy_completed evidence
// ---------------------------------------------------------------------------

describe("Final checkpoint completion evidence", () => {
  it("delivered run: saved checkpoint records autonomy_completed with final status and call count", async () => {
    const { client, server, coordinator } = await setup({ integration: deliverAllGates });
    try {
      const data = toolJson(
        await client.callTool({ name: "swarm_run_autonomous", arguments: { ...NEW_RUN, checkpoint_path: "final-delivered.json" } })
      );
      assert.equal(data.status, "delivered", `run failed: ${JSON.stringify(data.notes)}`);

      const cp = readCheckpoint("final-delivered.json");
      const completions = completionEvents(cp);
      assert.equal(completions.length, 1, "exactly one completion event in the saved state");
      assert.equal(completions[0].payload.status, "delivered");
      assert.equal(completions[0].payload.calls, cp.call_logs.length, "completion reports the recorded call count");
      assert.equal(completions[0].payload.calls, data.total_model_calls);
      assert.equal(autonomyKv(cp).status, "delivered");
      assert.equal(autonomyKv(cp).integration_rounds, data.integration_rounds);
      assert.equal(cp.final.status, "delivered");
      assert.ok(cp.final.gate_results.every((g: { passed: boolean }) => g.passed), "saved gate evidence stays passing");

      const sw = coordinator.getSwarm(String(data.swarm_id));
      assert.equal(sw.events.filter((e) => e.type === "autonomy_completed").length, 1, "no duplicate completion in memory");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("terminated run: saved completion status is terminated and failed gates never appear passed", async () => {
    const { client, server } = await setup({
      integration: (context) => {
        const gates = (context.gates as Array<{ gate_id: string }>) ?? [];
        return {
          action: "deliver",
          gate_results: gates.map((g) => ({ gate_id: g.gate_id, passed: g.gate_id !== "gate_auto", notes: "Checked." })),
          summary: "Claimed delivery.",
          rationale: "Attempting delivery with a failed gate.",
        };
      },
    });
    try {
      const data = toolJson(
        await client.callTool({
          name: "swarm_run_autonomous",
          arguments: { ...NEW_RUN, checkpoint_path: "final-terminated.json", max_integration_rounds: 2 },
        })
      );
      assert.equal(data.status, "terminated");
      assert.equal((data.final as { status: string }).status, "partial_terminated");

      const cp = readCheckpoint("final-terminated.json");
      const completions = completionEvents(cp);
      assert.equal(completions.length, 1);
      assert.equal(completions[0].payload.status, "terminated");
      assert.equal(completions[0].payload.calls, cp.call_logs.length);
      assert.equal(autonomyKv(cp).status, "terminated");
      const savedGate = autonomyKv(cp).last_gate_results?.find((g) => g.gate_id === "gate_auto");
      assert.equal(savedGate?.passed, false, "persisted autonomy state keeps the failed gate negative");
      const finalGate = cp.final.gate_results.find((g: { gate_id: string }) => g.gate_id === "gate_auto");
      assert.equal(finalGate.passed, false, "termination carries the last gate evidence; failed gates never appear passed");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("human-gate pause persists awaiting_human completion; continuation appends delivered completion", async () => {
    const { client, server } = await setup({ integration: deliverAllGates }, [AUTO_GATE, HUMAN_GATE]);
    try {
      const run1 = toolJson(
        await client.callTool({ name: "swarm_run_autonomous", arguments: { ...NEW_RUN, checkpoint_path: "final-human.json" } })
      );
      assert.equal(run1.status, "awaiting_human");
      assert.equal(run1.final, null);

      const paused = readCheckpoint("final-human.json");
      const pausedCompletions = completionEvents(paused);
      assert.equal(pausedCompletions.length, 1, "the pause itself is completion evidence");
      assert.equal(pausedCompletions[0].payload.status, "awaiting_human");
      assert.equal(autonomyKv(paused).status, "awaiting_human");
      assert.ok(paused.final == null, "no delivery persisted while a human gate is pending");

      const run2 = toolJson(
        await client.callTool({
          name: "swarm_run_autonomous",
          arguments: {
            swarm_id: String(run1.swarm_id),
            human_gate_results: [{ gate_id: "gate_human", passed: true, notes: "User approved." }],
          },
        })
      );
      assert.equal(run2.status, "delivered");
      assert.equal(
        (run2.calls_by_tier as Record<string, number>).specialist,
        (run1.calls_by_tier as Record<string, number>).specialist,
        "continuation must not re-execute accepted specialist work"
      );

      const delivered = readCheckpoint("final-human.json");
      const statuses = completionEvents(delivered).map((e) => e.payload.status);
      assert.deepEqual(statuses, ["awaiting_human", "delivered"], "each settled call leaves its own completion evidence");
      assert.equal(autonomyKv(delivered).status, "delivered");
      assert.equal(delivered.final.status, "delivered");
      const human = delivered.final.gate_results.find((g: { gate_id: string }) => g.gate_id === "gate_human");
      assert.equal(human.passed, true, "human sign-off persisted in gate evidence");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Interrupted-task pause after resume (recovery behavior preserved)
// ---------------------------------------------------------------------------

describe("Interrupted-task pause completion evidence", () => {
  it("resume + default continue persists awaiting_human completion with zero provider calls; consented retry delivers", async () => {
    const gate = makeGate();
    const first = await setup({ integration: deliverAllGates, gate });
    let swarmId = "";
    let taskId = "";
    try {
      const runPromise = first.client.callTool({
        name: "swarm_run_autonomous",
        arguments: { ...NEW_RUN, checkpoint_path: "final-evidence-original.json" },
      });
      await gate.started;
      // executeTask checkpoints "running" BEFORE the provider call: capture
      // that exact mid-execution checkpoint as the crash artifact.
      let cp = readCheckpoint("final-evidence-original.json");
      const deadline = Date.now() + 5000;
      for (;;) {
        cp = readCheckpoint("final-evidence-original.json");
        const running = Object.values(cp.tasks as Record<string, TaskRecord>).find((t) => t.status === "running");
        if (running) {
          taskId = running.task_id;
          break;
        }
        assert.ok(Date.now() < deadline, "checkpoint never reached the mid-execution crash window");
        await sleep(2);
      }
      writeCheckpoint("final-evidence-crash.json", cp);
      gate.release();
      const run1 = toolJson(await runPromise);
      assert.equal(run1.status, "delivered");
      swarmId = String(run1.swarm_id);
    } finally {
      gate.release();
      await first.client.close().catch(() => {});
      await first.server.close().catch(() => {});
    }

    // Fresh server: resume purely from the captured crash checkpoint.
    const second = await setup({ integration: deliverAllGates });
    try {
      const resumed = toolJson(
        await second.client.callTool({ name: "swarm_resume", arguments: { checkpoint_path: "final-evidence-crash.json" } })
      );
      assert.equal(resumed.swarm_id, swarmId);
      const sw2 = second.coordinator.getSwarm(swarmId);
      assert.equal(sw2.tasks[taskId].status, "failed", "interrupted task marked failed-interrupted, not re-run");
      assert.ok(sw2.tasks[taskId].interrupted_at);

      // Default continue: safe pause, no provider call, completion persisted.
      const paused = toolJson(
        await second.client.callTool({ name: "swarm_run_autonomous", arguments: { swarm_id: swarmId } })
      );
      assert.equal(paused.status, "awaiting_human");
      assert.equal(second.mock.calls.length, 0, "no consent -> no provider call");
      assert.equal(Object.keys(sw2.tasks).length, 1, "no replacement task dispatched");

      const pausedCp = readCheckpoint("final-evidence-crash.json");
      const pausedCompletions = completionEvents(pausedCp);
      assert.equal(pausedCompletions.length, 1, "the interrupted pause persists its completion event");
      assert.equal(pausedCompletions[0].payload.status, "awaiting_human");
      assert.equal(autonomyKv(pausedCp).status, "awaiting_human");
      assert.ok(pausedCp.events.some((e: { type: string }) => e.type === "autonomy_interrupted_pause"));
      assert.equal(pausedCp.tasks[taskId].status, "failed");

      // Explicit consent: recover and deliver under the SAME task ID.
      const retried = toolJson(
        await second.client.callTool({ name: "swarm_run_autonomous", arguments: { swarm_id: swarmId, retry_interrupted: true } })
      );
      assert.equal(retried.status, "delivered", `retry continue must deliver: ${JSON.stringify(retried.notes)}`);
      assert.equal((retried.tasks as { total: number }).total, 1, "no duplicate orphan task");
      assert.equal(sw2.tasks[taskId].status, "accepted");

      const finalCp = readCheckpoint("final-evidence-crash.json");
      const statuses = completionEvents(finalCp).map((e) => e.payload.status);
      assert.deepEqual(statuses, ["awaiting_human", "delivered"], "pause and recovery each leave completion evidence");
      assert.equal(autonomyKv(finalCp).status, "delivered");
      assert.equal(finalCp.tasks[taskId].status, "accepted");
      assert.equal(Object.keys(finalCp.tasks).length, 1);
    } finally {
      await second.client.close();
      await second.server.close();
    }
  });
});
