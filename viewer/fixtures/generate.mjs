// Regenerates the real-coordinator checkpoint fixtures used by viewer tests.
// Run from viewer/:  node fixtures/generate.mjs
// Requires the parent repository to be built (npm run build at the repo root).
// Checkpoints are written by the coordinator itself into this folder via
// BUILDING_BLOCKS_CHECKPOINT_DIR. Only large prompt strings are trimmed
// afterwards (system_prompt / prompt_used); all telemetry fields are verbatim.
import { pathToFileURL, fileURLToPath } from "node:url";
import { resolve, dirname } from "node:path";
import { writeFileSync, copyFileSync } from "node:fs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = here;
const load = (file) => import(pathToFileURL(resolve(root, "dist", file + ".js")).href);
const { createBuildingBlocksServer } = await load("server");
const { MockAdapter } = await load("adapters/mock");
const { createDefaultAdapterRegistry } = await load("adapters/index");

const { readCheckpoint } = await load("swarm/checkpoint-journal");

function trim(file) {
  const run = readCheckpoint(resolve(here, file));
  // Keep fixtures free of absolute local paths.
  if (run.checkpoint_path) run.checkpoint_path = run.checkpoint_path.split(/[\\/]/).pop();
  if (run.orchestrator) delete run.orchestrator.system_prompt;
  for (const team of Object.values(run.teams || {})) {
    if (team.lead) delete team.lead.system_prompt;
    for (const s of team.specialists || []) delete s.system_prompt;
  }
  for (const task of Object.values(run.tasks || {})) delete task.prompt_used;
  writeFileSync(resolve(here, file), JSON.stringify(run, null, 2));
  return run;
}

const envelope = {
  status: "complete",
  deliverable: { result: "UPSTREAM_975" },
  assumptions: [],
  needs: [],
  self_check: { passed: true, notes: "ok" },
};

async function setup(checkpoint, holdFirst = false) {
  let hold = holdFirst;
  let release;
  let heldResolve;
  const gate = new Promise((r) => (release = r));
  const held = new Promise((r) => (heldResolve = r));
  const { registry } = createDefaultAdapterRegistry();
  const mock = new MockAdapter("mock", async () => {
    if (hold) {
      hold = false;
      heldResolve();
      await gate;
    }
    return {
      text: JSON.stringify(envelope),
      usage: { input_tokens: 1600, output_tokens: 400 },
    };
  });
  registry.register(mock);
  const { coordinator: c } = createBuildingBlocksServer({ adapters: registry });
  const { swarm_id, suggested_plan } = await c.initSwarm({
    request:
      "Create an advanced 3D model of a medieval knight, battle-worn, game-ready",
    complexity: "M",
    models: { specialist_default: { provider: "mock", model: "mock-fast" } },
    model_bindings: {
      tiers: {
        orchestrator: "specialist_default",
        team_lead: "specialist_default",
        specialist: "specialist_default",
      },
    },
    budgets: { token_budget_total: 500000, cost_ceiling: 50 },
    skip_validation_pings: true,
    checkpoint_path: checkpoint,
  });
  c.submitPlan(suggested_plan);
  c.spawnTeam(swarm_id);
  const sw = c.getSwarm(swarm_id);
  const agents = Object.values(sw.teams).flatMap((t) => t.specialists);
  const dispatch = (i, objective, depends_on = [], execute = true, optional = false) => {
    const a = agents[i % agents.length];
    return c.dispatchTask({
      swarm_id,
      team_id: a.team_id,
      agent_id: a.agent_id,
      specialist_role: a.role_id,
      task: {
        model: "specialist_default",
        objective,
        output_spec: "JSON",
        acceptance: ["Ready"],
        depends_on,
        optional,
      },
      execute,
    });
  };
  const accept = (t, feedback = ["Looks right."]) =>
    c.reviewTask({ swarm_id, task_id: t.task_id, verdict: "accept", feedback });
  // Every non-optional team needs at least one accepted task before merge.
  const fillTeams = async () => {
    for (const team of Object.values(sw.teams)) {
      const hasAccepted = team.tasks.some((id) => sw.tasks[id]?.status === "accepted");
      if (hasAccepted) continue;
      const a = team.specialists[0];
      const t = await c.dispatchTask({
        swarm_id,
        team_id: team.team_id,
        agent_id: a.agent_id,
        specialist_role: a.role_id,
        task: {
          model: "specialist_default",
          objective: `Complete the ${team.name} pass`,
          output_spec: "JSON",
          acceptance: ["Ready"],
        },
      });
      await accept(t);
    }
  };
  return { c, sw, swarm_id, agents, dispatch, accept, fillTeams, release, held };
}

// Main fixture: mailbox consumption, dependency unblocking with automatic
// execution, revision cycles with escalation, blocked dependents, a blocked
// merge attempt (failed gate), then a successful delivery.
{
  const { c, sw, swarm_id, agents, dispatch, accept, fillTeams, release, held } = await setup(
    "checkpoint-run.json",
    true,
  );
  const lead = sw.teams[agents[0].team_id].lead;
  c.sendMessage({
    swarm_id,
    from: lead.agent_id,
    to: agents[0].agent_id,
    subject: "Handoff",
    body: "MESSAGE_984: use the accepted upstream proportions.",
  });
  // Start a held call. The scheduler checkpoints before the provider call, and
  // sendMessage checkpoints synchronously, so this captures the running task
  // plus a model_call_started event with no matching call log (in flight).
  const slow = dispatch(1, "Hold the line for in-flight capture");
  // Wait until the held call has actually started (model_call_started is
  // emitted asynchronously by the pipeline), then checkpoint via sendMessage.
  await held;
  c.sendMessage({
    swarm_id,
    from: agents[0].agent_id,
    to: "lead",
    body: "Status ping while a call is in flight.",
  });
  copyFileSync(resolve(here, "checkpoint-run.json"), resolve(here, "checkpoint-executing.json"));
  release();
  await accept(await slow);
  const a = await dispatch(0, "Block out the knight silhouette");
  const b = await dispatch(2, "Refine the pauldron bevels", [a.task_id], false);
  await accept(a, ["Silhouette reads well."]);
  // Acceptance unblocks b and kicks the scheduler pump asynchronously; drain
  // the queue so b actually executes before it is reviewed.
  await c.runQueued(swarm_id);
  await accept(sw.tasks[b.task_id]);
  const optional = await dispatch(3, "Paint the battle wear", [], true, true);
  const dependent = await dispatch(4, "Detail the greaves", [optional.task_id], false, true);
  for (let round = 1; round <= 3; round++) {
    await c.reviewTask({
      swarm_id,
      task_id: optional.task_id,
      verdict: "revise",
      feedback: [`Revision round ${round}: tighten the wear masks.`],
      auto_redispatch: round < 3,
    });
    if (round < 3) await c.runQueued(swarm_id);
  }
  c.sendMessage({
    swarm_id,
    from: agents[0].agent_id,
    to: "lead",
    body: "Acknowledged the handoff; starting the next pass.",
  });
  await fillTeams();
  const gates = sw.blackboard.plan.gates;
  const gateResults = (passed) =>
    (gates.length ? gates : [{ gate_id: "quality" }]).map((g, i) => ({
      gate_id: g.gate_id,
      passed: passed || i !== 0,
      notes: passed ? "Confirmed." : i === 0 ? "Failed: visual parity check rejected." : "Auto-evaluated against open issues.",
    }));
  let blockedMessage = null;
  try {
    c.mergeSwarm({ swarm_id, gate_results: gateResults(false) });
  } catch (err) {
    blockedMessage = err.message;
  }
  if (!blockedMessage) throw new Error("Expected the failed-gate merge to be blocked.");
  c.mergeSwarm({ swarm_id, summary: "Integrated knight asset package.", gate_results: gateResults(true) });
  const run = trim("checkpoint-run.json");
  trim("checkpoint-executing.json");
  console.log("checkpoint-run.json", {
    tasks: Object.keys(run.tasks).length,
    calls: run.call_logs.length,
    events: run.events.length,
    messages: run.blackboard.messages.map((m) => [m.to, m.consumed_by ?? null]),
    optional_status: run.tasks[optional.task_id].status,
    dependent_status: run.tasks[dependent.task_id].status,
    attempts: run.tasks[optional.task_id].execution_attempts,
    final: run.final?.status,
  });
}

// Healthy fixture: one accepted task per team, all gates pass, no flags.
{
  const { c, sw, swarm_id, accept, fillTeams } = await setup("checkpoint-healthy.json");
  await fillTeams();
  c.mergeSwarm({
    swarm_id,
    gate_results: sw.blackboard.plan.gates.map((g) => ({ gate_id: g.gate_id, passed: true })),
  });
  const run = trim("checkpoint-healthy.json");
  console.log("checkpoint-healthy.json", {
    tasks: Object.keys(run.tasks).length,
    calls: run.call_logs.length,
    final: run.final?.status,
  });
}

// The scheduler pump may checkpoint asynchronously after a merge; let pending
// writes settle, then scrub absolute local paths from every generated fixture.
await new Promise((r) => setTimeout(r, 100));
for (const file of ["checkpoint-run.json", "checkpoint-executing.json", "checkpoint-healthy.json"]) {
  const run = readCheckpoint(resolve(here, file));
  if (run.checkpoint_path) run.checkpoint_path = run.checkpoint_path.split(/[\\/]/).pop();
  writeFileSync(resolve(here, file), JSON.stringify(run, null, 2));
}
