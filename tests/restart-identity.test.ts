/**
 * Interrupted-task identity on recovery and autonomous continuation
 * (judge round 1, Finding 2 / probe E2c) and partial-termination gate
 * evidence (Finding 5 / probe G2).
 *
 * Covers the mid-execution crash window on a FRESH server: resume from the
 * captured checkpoint, safe default pause without silent replay, explicit
 * retry_interrupted consent recovering and delivering under the SAME task ID,
 * durable dispatch mapping across crash windows (including checkpoints written
 * before the mapping existed), idempotent dispatch, bounded retries, budget
 * safety, and negative partial-gate evidence.
 *
 * Direct SwarmCoordinator + MockAdapter and in-memory MCP transport only; no
 * network. The retry continuation calls runAutonomousSwarm directly because
 * the swarm_run_autonomous server-schema wiring of retry_interrupted is owned
 * by the runtime workstream; swarm_resume is exercised through the real server.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDefaultAdapterRegistry, MockAdapter } from "../src/adapters/index.js";
import { SwarmCoordinator, MAX_INTERRUPTED_TASK_ATTEMPTS, isInterruptedTask } from "../src/swarm/coordinator.js";
import { runAutonomousSwarm } from "../src/swarm/autonomy.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { SwarmAdapterError } from "../src/types.js";
import type {
  AcceptanceGate,
  CallContext,
  ModelEntry,
  NormalizedRequest,
  PlannedTeam,
  RoleProfile,
  SwarmPlan,
  TaskRecord,
  TaskSpec,
} from "../src/types.js";

const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-restart-identity-"));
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

function specialistObjective(req: NormalizedRequest): string {
  return lastUserText(req).match(/# \[L5\] YOUR TASK\n([^\n]+)/)?.[1] ?? "";
}

// ---------------------------------------------------------------------------
// Mini profile + tier-aware mock
// ---------------------------------------------------------------------------

function miniProfile(gates: AcceptanceGate[]): RoleProfile {
  return {
    profile_id: "restart_identity_test",
    domain: "Restart Identity Test",
    description: "Minimal profile for interrupted-task identity tests.",
    keywords: ["restart_identity_test"],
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

interface Gate {
  /** Resolves when the gated specialist call starts (checkpoint already written). */
  started: Promise<void>;
  /** The gated call blocks on this until the test releases it. */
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
  /** When set, the specialist call for the [GATED] objective blocks until released. */
  gate?: Gate;
  integration: (context: Record<string, unknown>) => Record<string, unknown>;
}

function identityMockHandler(opts: HandlerOpts) {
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
      return {
        json: {
          action: "dispatch_tasks",
          tasks: [
            { specialist_role: "worker", objective: "Produce artifact task 0", output_spec: "JSON artifact", acceptance: ["Artifact present"] },
            { specialist_role: "worker", objective: "Produce artifact task 1 [GATED]", output_spec: "JSON artifact", acceptance: ["Artifact present"] },
          ],
          rationale: "Two independent tasks, one per worker.",
        },
        usage: FIXED_USAGE,
      };
    }
    const objective = specialistObjective(req);
    if (opts.gate && objective.includes("[GATED]")) {
      opts.gate.signal();
      await opts.gate.promise;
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
  const mock = new MockAdapter("mock", identityMockHandler(opts));
  registry.register(mock);
  const { server, coordinator } = createBuildingBlocksServer({ adapters: registry });
  coordinator.profiles.register(miniProfile(gates));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "restart-identity-test", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server, coordinator, mock };
}

function toolJson(res: { content: unknown; isError?: boolean }): Record<string, unknown> {
  assert.ok(!res.isError, `tool errored: ${JSON.stringify(res.content)}`);
  return JSON.parse((res.content as Array<{ text: string }>)[0].text) as Record<string, unknown>;
}

const NEW_RUN = {
  request: "restart_identity_test produce two artifacts",
  profile_hint: "restart_identity_test",
  complexity: "S",
  models: { "mock-fast": { provider: "mock", model: "mock-fast", cost_tier: 1, tags: ["general"] } },
  model_bindings: { tiers: { orchestrator: "mock-fast", team_lead: "mock-fast", specialist: "mock-fast" } },
  skip_validation_pings: true,
  staffing: { target_specialists: 2 },
  budgets: { token_budget_total: 200000, cost_ceiling: 1000 },
  limits: { max_review_rounds: 5, timeout_seconds_per_task: 30 },
};

/**
 * Start an autonomous run whose [GATED] specialist call blocks mid-execution,
 * capture the checkpoint at that instant (task 1 running), then release and
 * let the original run finish. Returns the captured checkpoint and run result.
 */
async function runAndCaptureMidExecution(checkpointName: string, captureName: string) {
  const gate = makeGate();
  const first = await setup({ gate, integration: deliverAllGates });
  try {
    const runPromise = first.client.callTool({
      name: "swarm_run_autonomous",
      arguments: { ...NEW_RUN, checkpoint_path: checkpointName },
    });
    await gate.started;
    // executeTask checkpoints "running" BEFORE the provider call, so the file
    // now reflects the mid-execution crash window. Wait until the non-gated
    // task has settled (awaiting_review/accepted) while the gated one stays
    // running, then capture that exact checkpoint.
    let cp = readCheckpoint(checkpointName);
    const deadline = Date.now() + 5000;
    for (;;) {
      cp = readCheckpoint(checkpointName);
      const tasks = Object.values(cp.tasks as Record<string, TaskRecord>);
      const gated = tasks.find((t) => t.spec.objective.includes("[GATED]"));
      const other = tasks.find((t) => !t.spec.objective.includes("[GATED]"));
      if (gated?.status === "running" && other && ["awaiting_review", "accepted"].includes(other.status)) break;
      assert.ok(Date.now() < deadline, "checkpoint never reached the mid-execution crash window");
      await sleep(2);
    }
    writeCheckpoint(captureName, cp);
    gate.release();
    const run1 = toolJson(await runPromise);
    return { cp, run1, first };
  } catch (e) {
    gate.release();
    await first.client.close().catch(() => {});
    await first.server.close().catch(() => {});
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Direct-coordinator helpers (no server)
// ---------------------------------------------------------------------------

function teamSpec(team_id: string): PlannedTeam {
  return {
    team_id,
    lead_title: `${team_id} lead`,
    mandate: `${team_id} mandate`,
    specialists: [{ role_id: "worker", count: 1 }],
    consumes: [],
    produces: [],
    optional: false,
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

function fixedUsageMock(handler?: (objective: string) => void) {
  return new MockAdapter("mock", async (req) => {
    const objective = specialistObjective(req);
    handler?.(objective);
    return {
      text: JSON.stringify({
        status: "complete",
        deliverable: { ok: true, marker: `ARTIFACT:${objective}` },
        assumptions: [],
        needs: [],
        self_check: { passed: true, notes: "" },
      }),
      usage: FIXED_USAGE,
    };
  });
}

function newCoord(mock?: MockAdapter) {
  const { registry } = createDefaultAdapterRegistry();
  const m = mock ?? fixedUsageMock();
  registry.register(m);
  return { c: new SwarmCoordinator({ adapters: registry }), mock: m };
}

async function initWithCheckpoint(c: SwarmCoordinator, checkpoint_path: string, gates: AcceptanceGate[] = []) {
  const init = await c.initSwarm({
    request: "Plan a neighborhood bake sale fundraiser",
    specialist_model: { provider: "mock", model: "mock-fast" },
    skip_validation_pings: true,
    checkpoint_path,
  });
  c.submitPlan(makePlan(init.swarm_id, [teamSpec("alpha"), teamSpec("beta")], gates));
  c.spawnTeam(init.swarm_id);
  return init.swarm_id;
}

/** Rewrite a checkpoint so the given task was caught mid-execution ("running"). */
function simulateCrashMidExecution(name: string, taskId: string, patch?: (t: TaskRecord) => void) {
  const cp = readCheckpoint(name);
  const t = cp.tasks[taskId] as TaskRecord;
  t.status = "running";
  delete t.envelope;
  delete t.produced_by;
  patch?.(t);
  writeCheckpoint(name, cp);
}

// ---------------------------------------------------------------------------
// E2c: mid-execution crash on a fresh server
// ---------------------------------------------------------------------------

describe("Restart identity: mid-execution crash recovery (E2c)", () => {
  it("default continue pauses safely with diagnostics; explicit retry delivers under the same task IDs", async () => {
    const { cp, run1, first } = await runAndCaptureMidExecution("e2c-original.json", "e2c-crash.json");
    try {
      assert.equal(run1.status, "delivered");
      const swarmId = String(run1.swarm_id);
      const tasks = cp.tasks as Record<string, TaskRecord>;
      const t1 = Object.values(tasks).find((t) => t.spec.objective.includes("[GATED]"))!;
      const t0 = Object.values(tasks).find((t) => !t.spec.objective.includes("[GATED]"))!;
      assert.equal(t1.status, "running");
      assert.ok(["awaiting_review", "accepted"].includes(t0.status), "task 0 settled before the crash capture");
      const capturedTokens = (cp.budget_snapshot as { total_tokens: number }).total_tokens;

      await first.client.close();
      await first.server.close();

      // Fresh server: resume purely from the captured checkpoint file.
      const second = await setup({ integration: deliverAllGates });
      try {
        const resumed = toolJson(
          await second.client.callTool({ name: "swarm_resume", arguments: { checkpoint_path: "e2c-crash.json" } })
        );
        assert.equal(resumed.swarm_id, swarmId);
        const sw2 = second.coordinator.getSwarm(swarmId);
        assert.equal(sw2.tasks[t1.task_id].status, "failed", "interrupted task marked failed, not re-run");
        assert.ok(sw2.tasks[t1.task_id].interrupted_at, "durable interrupted marker set");
        assert.equal(sw2.tasks[t1.task_id].error?.retryable, true);
        assert.ok(isInterruptedTask(sw2.tasks[t1.task_id]));
        assert.equal(second.mock.calls.length, 0, "resume makes no provider call");
        assert.equal(second.coordinator.getBudget(swarmId).total_tokens, capturedTokens, "budget restored exactly");

        // Default continue: safe pause, zero provider calls, no silent replay.
        const paused = await runAutonomousSwarm(second.coordinator, { swarm_id: swarmId });
        assert.equal(paused.status, "awaiting_human");
        assert.equal(paused.final, null);
        assert.equal(second.mock.calls.length, 0, "no consent -> no re-execution of ambiguous work");
        assert.equal(sw2.tasks[t1.task_id].status, "failed");
        assert.equal(Object.keys(sw2.tasks).length, 2, "no replacement task dispatched");
        assert.ok(paused.notes.some((n) => n.includes("retry_interrupted")), "actionable retry guidance in notes");
        const pauseEvt = sw2.events.find((e) => e.type === "autonomy_interrupted_pause");
        assert.ok(pauseEvt, "pause event recorded");
        assert.ok(JSON.stringify(pauseEvt!.payload).includes(t1.task_id));

        // Explicit consent: recover and deliver with the SAME task IDs.
        const retried = await runAutonomousSwarm(second.coordinator, { swarm_id: swarmId, retry_interrupted: true });
        assert.equal(retried.status, "delivered", `retry continue must deliver: ${JSON.stringify(retried.notes)}`);
        assert.equal(retried.tasks.total, 2, "no duplicate orphan task");
        assert.deepEqual(retried.tasks.by_status, { accepted: 2 });
        assert.ok(sw2.tasks[t0.task_id] && sw2.tasks[t1.task_id], "original task IDs preserved");
        assert.equal(sw2.tasks[t1.task_id].status, "accepted");
        assert.equal((retried.final as { status: string }).status, "delivered");

        // Accepted/already-settled work is never re-executed; the interrupted
        // objective runs exactly once on the fresh server, under its old ID.
        const t0Reruns = second.mock.calls.filter(
          (c) => c.ctx.tier === "specialist" && specialistObjective(c.req) === t0.spec.objective
        );
        assert.equal(t0Reruns.length, 0, "task 0 must not re-execute after recovery");
        const t1Calls = second.mock.calls.filter((c) => c.ctx.tier === "specialist" && c.ctx.task_id === t1.task_id);
        assert.equal(t1Calls.length, 1, "interrupted objective re-executed exactly once, same task ID");
        assert.ok(specialistObjective(t1Calls[0].req).includes("[GATED]"));

        // Budget safety: restored spend + retry spend, fully accounted, no overspend.
        assert.equal(
          retried.budget.total_tokens,
          capturedTokens + second.mock.calls.length * 2000,
          "budget = restored checkpoint spend + exactly the new provider calls"
        );
        assert.ok(retried.budget.total_tokens <= 200000);
        assert.ok(retried.budget.total_tokens > capturedTokens, "retry spend accounted on top of restored budget");

        // Audit: explicit retry events, no silent replay.
        const retryEvt = sw2.events.find((e) => e.type === "autonomy_interrupted_retry");
        assert.ok(retryEvt && (retryEvt!.payload as { task_id: string }).task_id === t1.task_id);
        assert.ok(sw2.events.some((e) => e.type === "task_retry_queued"));
        const retryTransition = sw2.events.find(
          (e) => e.type === "task_state_changed" && (e.payload as { task_id: string; from: string; to: string }).task_id === t1.task_id && (e.payload as { from: string }).from === "failed" && (e.payload as { to: string }).to === "queued"
        );
        assert.ok(retryTransition, "failed -> queued retry transition is auditable");

        // The delivered checkpoint preserves identity too.
        const finalCp = readCheckpoint("e2c-crash.json");
        assert.equal(finalCp.tasks[t1.task_id].status, "accepted");
        assert.equal(Object.keys(finalCp.tasks).length, 2);
      } finally {
        await second.client.close();
        await second.server.close();
      }
    } finally {
      await first.client.close().catch(() => {});
      await first.server.close().catch(() => {});
    }
  });

  it("adopts an interrupted task from a checkpoint whose dispatch mapping predates the fix (no orphan)", async () => {
    const { cp, run1, first } = await runAndCaptureMidExecution("legacy-original.json", "legacy-crash.json");
    try {
      assert.equal(run1.status, "delivered");
      const swarmId = String(run1.swarm_id);
      const tasks = cp.tasks as Record<string, TaskRecord>;
      const t1 = Object.values(tasks).find((t) => t.spec.objective.includes("[GATED]"))!;
      const t0 = Object.values(tasks).find((t) => !t.spec.objective.includes("[GATED]"))!;

      // Simulate a pre-fix checkpoint: the in-flight task's plan index was not
      // yet mapped (mapping used to be persisted only after dispatch returned).
      const legacy = readCheckpoint("legacy-crash.json");
      const autonomy = legacy.blackboard.kv.autonomy as {
        lead_task_ids: Record<string, Array<string | null>>;
        lead_dispatched: Record<string, number[]>;
      };
      const idx1 = autonomy.lead_task_ids.alpha.indexOf(t1.task_id);
      assert.ok(idx1 >= 0, "fixed runtime persists the mapping before dispatch");
      autonomy.lead_task_ids.alpha[idx1] = null;
      autonomy.lead_dispatched.alpha = autonomy.lead_dispatched.alpha.filter((i) => i !== idx1);
      writeCheckpoint("legacy-crash.json", legacy);

      await first.client.close();
      await first.server.close();

      const second = await setup({ integration: deliverAllGates });
      try {
        await second.client.callTool({ name: "swarm_resume", arguments: { checkpoint_path: "legacy-crash.json" } });
        const result = await runAutonomousSwarm(second.coordinator, { swarm_id: swarmId, retry_interrupted: true });
        assert.equal(result.status, "delivered", `legacy-checkpoint retry must deliver: ${JSON.stringify(result.notes)}`);
        assert.equal(result.tasks.total, 2, "interrupted task adopted, not replaced by an orphan");
        assert.deepEqual(result.tasks.by_status, { accepted: 2 });
        const sw2 = second.coordinator.getSwarm(swarmId);
        assert.equal(sw2.tasks[t1.task_id].status, "accepted", "same task ID recovered");
        assert.equal(sw2.tasks[t0.task_id].status, "accepted");
        const t1Calls = second.mock.calls.filter((c) => c.ctx.tier === "specialist" && c.ctx.task_id === t1.task_id);
        assert.equal(t1Calls.length, 1);
        const t0Reruns = second.mock.calls.filter(
          (c) => c.ctx.tier === "specialist" && specialistObjective(c.req) === t0.spec.objective
        );
        assert.equal(t0Reruns.length, 0);
      } finally {
        await second.client.close();
        await second.server.close();
      }
    } finally {
      await first.client.close().catch(() => {});
      await first.server.close().catch(() => {});
    }
  });

  it("re-dispatches under the preallocated ID when the crash hit between mapping persistence and task creation", async () => {
    const { cp, run1, first } = await runAndCaptureMidExecution("window-original.json", "window-crash.json");
    try {
      assert.equal(run1.status, "delivered");
      const swarmId = String(run1.swarm_id);
      const tasks = cp.tasks as Record<string, TaskRecord>;
      const t1 = Object.values(tasks).find((t) => t.spec.objective.includes("[GATED]"))!;
      const t0 = Object.values(tasks).find((t) => !t.spec.objective.includes("[GATED]"))!;

      // Crash window: the durable mapping names the preallocated task ID, but
      // the task record was never created (process died right after the
      // pre-dispatch checkpoint). No provider call for it is logged.
      const windowCp = readCheckpoint("window-crash.json");
      const autonomy = windowCp.blackboard.kv.autonomy as { lead_task_ids: Record<string, Array<string | null>> };
      assert.ok(autonomy.lead_task_ids.alpha.includes(t1.task_id), "mapping persisted before dispatch");
      delete windowCp.tasks[t1.task_id];
      // This snapshot predates task start, so it also predates the runtime intent.
      windowCp.updates = windowCp.updates?.filter((u: {task: string}) => u.task !== t1.task_id);
      windowCp.teams.alpha.tasks = (windowCp.teams.alpha.tasks as string[]).filter((id: string) => id !== t1.task_id);
      assert.ok(
        !(windowCp.call_logs as Array<{ task_id?: string }>).some((l) => l.task_id === t1.task_id),
        "no completed call log for the never-created task"
      );
      writeCheckpoint("window-crash.json", windowCp);

      await first.client.close();
      await first.server.close();

      const second = await setup({ integration: deliverAllGates });
      try {
        await second.client.callTool({ name: "swarm_resume", arguments: { checkpoint_path: "window-crash.json" } });
        // No failed-interrupted task exists, so no consent is needed: the mapped
        // but never-created task is dispatched under its preallocated ID.
        const result = await runAutonomousSwarm(second.coordinator, { swarm_id: swarmId });
        assert.equal(result.status, "delivered", `crash-window continue must deliver: ${JSON.stringify(result.notes)}`);
        assert.equal(result.tasks.total, 2, "no duplicate task for the crash window");
        const sw2 = second.coordinator.getSwarm(swarmId);
        assert.ok(sw2.tasks[t1.task_id], "task created under the SAME preallocated ID");
        assert.equal(sw2.tasks[t1.task_id].status, "accepted");
        assert.equal(sw2.tasks[t0.task_id].status, "accepted");
        const t1Calls = second.mock.calls.filter((c) => c.ctx.tier === "specialist" && c.ctx.task_id === t1.task_id);
        assert.equal(t1Calls.length, 1);
        const t0Reruns = second.mock.calls.filter(
          (c) => c.ctx.tier === "specialist" && specialistObjective(c.req) === t0.spec.objective
        );
        assert.equal(t0Reruns.length, 0);
      } finally {
        await second.client.close();
        await second.server.close();
      }
    } finally {
      await first.client.close().catch(() => {});
      await first.server.close().catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// Idempotent dispatch + bounded explicit retry (coordinator level)
// ---------------------------------------------------------------------------

describe("Restart identity: idempotent dispatch and bounded retry", () => {
  it("dispatchTask with a preallocated task_id never duplicates or silently re-executes recorded work", async () => {
    const { c, mock } = newCoord();
    const swarm_id = await initWithCheckpoint(c, "idem.json");
    const taskId = "task_idem0001";

    const queued = await c.dispatchTask({ swarm_id, team_id: "alpha", specialist_role: "worker", task: spec("idem work"), task_id: taskId, execute: false });
    assert.equal(queued.task_id, taskId);
    assert.equal(queued.status, "queued");
    assert.equal(mock.calls.length, 0);

    // Re-dispatch of the same ID adopts the queued task and settles it once.
    const executed = await c.dispatchTask({ swarm_id, team_id: "alpha", specialist_role: "worker", task: spec("idem work"), task_id: taskId });
    assert.equal(executed.task_id, taskId);
    assert.equal(executed.status, "awaiting_review");
    assert.equal(mock.calls.length, 1);

    // Re-dispatch of reviewable work returns it untouched.
    const again = await c.dispatchTask({ swarm_id, team_id: "alpha", specialist_role: "worker", task: spec("idem work"), task_id: taskId });
    assert.equal(again.status, "awaiting_review");
    assert.equal(mock.calls.length, 1, "reviewable work is never re-executed");

    await c.reviewTask({ swarm_id, task_id: taskId, verdict: "accept" });
    const accepted = await c.dispatchTask({ swarm_id, team_id: "alpha", specialist_role: "worker", task: spec("idem work"), task_id: taskId });
    assert.equal(accepted.status, "accepted");
    assert.equal(mock.calls.length, 1, "accepted work is never re-executed");
    assert.equal(c.getSwarm(swarm_id).teams.alpha.tasks.filter((id) => id === taskId).length, 1, "no duplicate team task entry");

    // A preallocated ID belonging to another team is rejected, not adopted.
    await assert.rejects(
      () => c.dispatchTask({ swarm_id, team_id: "beta", specialist_role: "worker", task: spec("other"), task_id: taskId }),
      /belongs to team/
    );
  });

  it("retryInterruptedTask preserves identity, bounds attempts, and refuses non-interrupted failures", async () => {
    const { c } = newCoord();
    const swarm_id = await initWithCheckpoint(c, "retry-bound.json");
    const t = await c.dispatchTask({ swarm_id, team_id: "alpha", specialist_role: "worker", task: spec("retry me") });
    await c.reviewTask({ swarm_id, task_id: t.task_id, verdict: "accept" });
    simulateCrashMidExecution("retry-bound.json", t.task_id);

    const { c: c2, mock: mock2 } = newCoord();
    const sw2 = await c2.resumeSwarm("retry-bound.json");
    assert.equal(sw2.tasks[t.task_id].status, "failed");
    assert.ok(sw2.tasks[t.task_id].interrupted_at);
    assert.equal(mock2.calls.length, 0);

    // Recovery never auto-retries, even via an explicit drain.
    await c2.runQueued(swarm_id);
    assert.equal(mock2.calls.length, 0, "no silent replay of interrupted work");

    const res = c2.retryInterruptedTask(swarm_id, t.task_id);
    assert.equal(res.retried, true);
    assert.equal(res.task.task_id, t.task_id, "same task identity");
    assert.equal(res.task.status, "queued");
    await c2.runQueued(swarm_id);
    assert.equal(sw2.tasks[t.task_id].status, "awaiting_review");
    assert.equal(mock2.calls.length, 1);
    assert.equal(mock2.calls[0].ctx.task_id, t.task_id, "retry executes under the original task ID");
    await c2.reviewTask({ swarm_id, task_id: t.task_id, verdict: "accept" });
    assert.equal(sw2.tasks[t.task_id].execution_attempts, 2);
    assert.equal(sw2.artifacts![t.task_id].task_id, t.task_id, "artifact lineage preserved");

    // Attempt bound: a task already at the cap is refused, stays failed.
    const t2 = await c2.dispatchTask({ swarm_id, team_id: "alpha", specialist_role: "worker", task: spec("cap me") });
    await c2.reviewTask({ swarm_id, task_id: t2.task_id, verdict: "accept" });
    simulateCrashMidExecution("retry-bound.json", t2.task_id, (task) => {
      task.execution_attempts = MAX_INTERRUPTED_TASK_ATTEMPTS;
    });
    const { c: c3, mock: mock3 } = newCoord();
    const sw3 = await c3.resumeSwarm("retry-bound.json");
    const capped = c3.retryInterruptedTask(swarm_id, t2.task_id);
    assert.equal(capped.retried, false);
    assert.equal(capped.reason, "attempt_cap");
    assert.equal(sw3.tasks[t2.task_id].status, "failed");
    await c3.runQueued(swarm_id);
    assert.equal(mock3.calls.length, 0, "attempt-capped task is not replayed");

    // A plain provider failure is NOT interrupted work and cannot use this path.
    const failMock = new MockAdapter("mock", async () => {
      throw new SwarmAdapterError({ code: "invalid_request", message: "bad request", retryable: false });
    });
    const { c: c4 } = newCoord(failMock);
    const failSwarm = await initWithCheckpoint(c4, "plain-fail.json");
    const failed = await c4.dispatchTask({ swarm_id: failSwarm, team_id: "alpha", specialist_role: "worker", task: spec("plain failure") });
    assert.equal(failed.status, "failed");
    assert.equal(failed.interrupted_at, undefined);
    assert.throws(() => c4.retryInterruptedTask(failSwarm, failed.task_id), /not a failed-interrupted task/);
  });
});

// ---------------------------------------------------------------------------
// G2: partial-termination gate evidence
// ---------------------------------------------------------------------------

describe("Partial termination: failed or missing gates never appear passed (G2)", () => {
  it("carries the run's refused gate evidence into the partial deliverable", async () => {
    const gates: AcceptanceGate[] = [
      { gate_id: "gA", owner: "orchestrator", criteria: ["must hold"] },
      { gate_id: "gB", owner: "orchestrator", criteria: ["must hold too"] },
    ];
    const { client, server, coordinator } = await setup(
      {
        integration: (context) => {
          const gs = (context.gates as Array<{ gate_id: string }>) ?? [];
          return {
            action: "deliver",
            gate_results: gs.map((g) => ({ gate_id: g.gate_id, passed: g.gate_id !== "gA", notes: "Orchestrator claim." })),
            summary: "Claimed delivery.",
            rationale: "Attempting delivery with a failed gate.",
          };
        },
      },
      gates
    );
    try {
      const data = toolJson(
        await client.callTool({
          name: "swarm_run_autonomous",
          arguments: { ...NEW_RUN, staffing: { target_specialists: 1 }, max_integration_rounds: 2 },
        })
      );
      assert.equal(data.status, "terminated");
      const final = data.final as { status: string; gate_results: Array<{ gate_id: string; passed: boolean; notes?: string }> };
      assert.equal(final.status, "partial_terminated");
      const gA = final.gate_results.find((g) => g.gate_id === "gA")!;
      const gB = final.gate_results.find((g) => g.gate_id === "gB")!;
      assert.equal(gA.passed, false, "the gate that failed the run must NOT appear passed in the partial");
      assert.ok(!/Auto-evaluated/.test(gA.notes ?? ""), "failed gate must not be auto-passed");
      assert.equal(gB.passed, true, "explicit passing evidence is carried through");
      const resultGates = data.gate_results as Array<{ gate_id: string; passed: boolean }>;
      assert.equal(resultGates.find((g) => g.gate_id === "gA")?.passed, false);
      const sw = coordinator.getSwarm(String(data.swarm_id));
      assert.ok(sw.events.filter((e) => e.type === "autonomy_delivery_refused").length >= 2);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("termination without any gate evidence reports every gate as not passed", async () => {
    const gates: AcceptanceGate[] = [{ gate_id: "g1", owner: "orchestrator", criteria: ["ok"] }];
    const { c } = newCoord();
    const swarm_id = await initWithCheckpoint(c, "no-evidence.json", gates);
    const t = await c.dispatchTask({ swarm_id, team_id: "alpha", specialist_role: "worker", task: spec("work") });
    await c.reviewTask({ swarm_id, task_id: t.task_id, verdict: "accept" });

    const partial = c.terminateSwarm(swarm_id, "stopped before gate evaluation");
    assert.equal(partial.status, "partial_terminated");
    const g1 = partial.gate_results.find((g) => g.gate_id === "g1")!;
    assert.equal(g1.passed, false, "missing evidence must never auto-pass on termination");
    assert.match(g1.notes ?? "", /No gate evidence/);

    const sw = c.getSwarm(swarm_id);
    assert.equal(sw.phase, "TERMINATED");
    assert.throws(() => c.terminateSwarm(swarm_id, "replace evidence", {
      gate_results: [{ gate_id: "g1", passed: true }],
    }), /already final/);
    assert.equal(sw.final, partial);

    // Explicit evidence supplied at the original termination is honored.
    const other = await initWithCheckpoint(c, "with-evidence.json", gates);
    const withEvidence = c.terminateSwarm(other, "stopped with evidence", {
      gate_results: [{ gate_id: "g1", passed: true, notes: "Host sign-off." }],
    });
    assert.equal(withEvidence.gate_results.find((g) => g.gate_id === "g1")?.passed, true);
  });

  it("call-cap termination before integration shows no gate as passed", async () => {
    const { client, server } = await setup({ integration: deliverAllGates });
    try {
      const data = toolJson(
        await client.callTool({
          name: "swarm_run_autonomous",
          arguments: { ...NEW_RUN, staffing: { target_specialists: 1 }, max_model_calls: 3 },
        })
      );
      assert.equal(data.status, "call_cap_reached");
      const final = data.final as { status: string; gate_results: Array<{ gate_id: string; passed: boolean; notes?: string }> };
      assert.equal(final.status, "partial_terminated");
      assert.ok(final.gate_results.length >= 1);
      for (const g of final.gate_results) {
        assert.equal(g.passed, false, `gate ${g.gate_id} must not appear passed without evidence`);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});
