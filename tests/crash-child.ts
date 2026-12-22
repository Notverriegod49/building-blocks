/**
 * Crash-test child fixture (NOT a test file): runs a real SwarmCoordinator with
 * an offline MockAdapter, accepts one task, then hangs mid-execution on a
 * second task so the parent test can hard-kill THIS process at a deterministic
 * barrier. The durable "running" checkpoint is written before the provider
 * call, so the barrier guarantees the exact on-disk crash window.
 *
 * argv[2] = checkpoint file name inside BUILDING_BLOCKS_CHECKPOINT_DIR.
 * stdout carries exactly one line: BARRIER <json>. Errors go to stderr.
 */
import { readCheckpoint } from "../src/swarm/checkpoint-journal.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDefaultAdapterRegistry, MockAdapter } from "../src/adapters/index.js";
import { SwarmCoordinator } from "../src/swarm/coordinator.js";
import type { NormalizedRequest, PlannedTeam, SwarmPlan, TaskSpec } from "../src/types.js";

export const UPSTREAM_ID = "task_upstream_unit";
export const GATED_ID = "task_gated_unit";
export const DOWNSTREAM_ID = "task_downstream_unit";
export const FIXED_USAGE = { input_tokens: 1600, output_tokens: 400 };

function objectiveOf(req: NormalizedRequest): string {
  const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
  const text = lastUser && lastUser.content[0]?.type === "text" ? lastUser.content[0].text : "";
  return text.match(/# \[L5\] YOUR TASK\n([^\n]+)/)?.[1] ?? "";
}

function envelopeFor(objective: string) {
  return {
    status: "complete",
    deliverable: { marker: `ARTIFACT:${objective}` },
    assumptions: [],
    needs: [],
    self_check: { passed: true, notes: "ok" },
  };
}

async function main(): Promise<void> {
  const checkpointName = process.argv[2];
  const baseDir = process.env.BUILDING_BLOCKS_CHECKPOINT_DIR;
  if (!checkpointName || !baseDir) {
    console.error("crash-child requires argv[2]=checkpoint name and BUILDING_BLOCKS_CHECKPOINT_DIR");
    process.exit(1);
  }
  const checkpointFile = path.join(baseDir, checkpointName);

  let swarmId = "";
  const mock = new MockAdapter("mock", async (req, _entry, ctx) => {
    const objective = objectiveOf(req);
    if (ctx.task_id === GATED_ID) {
      // executeTask checkpoints "running" BEFORE the provider call. The pump
      // may start this call before the downstream dispatch lands, so wait
      // (condition-based, bounded) until the durable checkpoint shows the
      // EXACT crash window, then signal the parent and hang until killed.
      const deadline = Date.now() + 10000;
      let cp: any;
      for (;;) {
        cp = readCheckpoint(checkpointFile);
        const ok =
          cp.swarm_id === swarmId &&
          cp.tasks[UPSTREAM_ID]?.status === "accepted" &&
          cp.tasks[GATED_ID]?.status === "running" &&
          cp.tasks[DOWNSTREAM_ID]?.status === "pending_deps" &&
          cp.budget_snapshot?.total_tokens === FIXED_USAGE.input_tokens + FIXED_USAGE.output_tokens;
        if (ok) break;
        if (Date.now() >= deadline) {
          console.error(`crash-child barrier state mismatch: ${JSON.stringify({
            swarm_id: cp.swarm_id,
            upstream: cp.tasks[UPSTREAM_ID]?.status,
            gated: cp.tasks[GATED_ID]?.status,
            downstream: cp.tasks[DOWNSTREAM_ID]?.status,
            tokens: cp.budget_snapshot?.total_tokens,
          })}`);
          process.exit(2);
        }
        await new Promise((r) => setTimeout(r, 2));
      }
      console.log(`BARRIER ${JSON.stringify({
        swarm_id: swarmId,
        checkpoint: checkpointName,
        tasks: { upstream: UPSTREAM_ID, gated: GATED_ID, downstream: DOWNSTREAM_ID },
        tokens: cp.budget_snapshot.total_tokens,
      })}`);
      // A pending promise alone does not keep the event loop alive: without a
      // ref'd handle this process exits on its own right after the barrier and
      // the parent's kill races that exit (load-sensitive). Hold the loop open
      // so the process is deterministically alive until the parent kills it.
      setInterval(() => {}, 1 << 30);
      await new Promise<never>(() => {});
    }
    const envelope = envelopeFor(objective);
    return { text: JSON.stringify(envelope), json: envelope, usage: FIXED_USAGE };
  });

  const { registry } = createDefaultAdapterRegistry();
  registry.register(mock);
  const c = new SwarmCoordinator({ adapters: registry });
  const init = await c.initSwarm({
    request: "Plan a neighborhood bake sale fundraiser",
    specialist_model: { provider: "mock", model: "mock-fast" },
    skip_validation_pings: true,
    checkpoint_path: checkpointName,
    budgets: { token_budget_total: 200000, cost_ceiling: 1000 },
  });
  swarmId = init.swarm_id;
  // Exercise pre-provider durability in the journal, after the plan publishes a base.
  c.getSwarm(swarmId).blackboard.kv.padding = "x".repeat(40000);

  const team: PlannedTeam = {
    team_id: "alpha",
    lead_title: "alpha lead",
    mandate: "alpha mandate",
    specialists: [{ role_id: "worker", count: 1 }],
    consumes: [],
    produces: [],
    optional: false,
  };
  const plan: SwarmPlan = {
    swarm_id: swarmId,
    domain: "test",
    complexity: "S",
    deliverables: [],
    teams: [team],
    contracts: [],
    integration_order: ["alpha"],
    gates: [],
    style_guide: {},
  };
  c.submitPlan(plan);
  c.spawnTeam(swarmId);

  const spec = (objective: string, extra: Partial<TaskSpec> = {}): TaskSpec => ({
    objective,
    output_spec: "JSON deliverable",
    acceptance: ["done"],
    ...extra,
  });

  const up = await c.dispatchTask({
    swarm_id: swarmId, team_id: "alpha", specialist_role: "worker",
    task: spec("upstream accepted work"), task_id: UPSTREAM_ID,
  });
  if (up.status !== "awaiting_review") throw new Error(`upstream did not settle: ${up.status}`);
  await c.reviewTask({ swarm_id: swarmId, task_id: UPSTREAM_ID, verdict: "accept" });

  await c.dispatchTask({
    swarm_id: swarmId, team_id: "alpha", specialist_role: "worker",
    task: spec("[GATED] long running work"), task_id: GATED_ID, execute: false,
  });
  await c.dispatchTask({
    swarm_id: swarmId, team_id: "alpha", specialist_role: "worker",
    task: spec("downstream work", { depends_on: [GATED_ID] }), task_id: DOWNSTREAM_ID, execute: false,
  });

  // Starts the gated task; its provider call hangs at the barrier until the
  // parent kills this process. Never settles.
  void c.runQueued(swarmId);
}

// Run only when spawned as the entry script; the parent test imports this
// module for the shared task-ID/usage constants and must NOT execute main().
const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isMain) {
  main().catch((e) => {
    console.error(`crash-child failed: ${(e as Error).stack ?? e}`);
    process.exit(1);
  });
}
