/**
 * Durable atomic checkpoints and validated restart recovery: state/budget
 * restoration, no duplicate side effects, interrupted-task handling, and
 * rejection of malformed or unsafe checkpoints.
 *
 * Direct SwarmCoordinator + MockAdapter only; no network. Checkpoints are written
 * to a per-process temporary directory via BUILDING_BLOCKS_CHECKPOINT_DIR.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDefaultAdapterRegistry, MockAdapter } from "../src/adapters/index.js";
import { SwarmCoordinator, CHECKPOINT_SCHEMA_VERSION } from "../src/swarm/coordinator.js";
import type { PlannedTeam, SwarmPlan, TaskSpec } from "../src/types.js";

const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-recovery-"));
process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = baseDir;

before(() => {
  process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = baseDir;
});
after(() => {
  fs.rmSync(baseDir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(5);
  }
  return predicate();
}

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
function makePlan(swarm_id: string, teams: PlannedTeam[]): SwarmPlan {
  return {
    swarm_id,
    domain: "test",
    complexity: "S",
    deliverables: [],
    teams,
    contracts: [],
    integration_order: teams.map((t) => t.team_id),
    gates: [],
    style_guide: {},
  };
}
const spec = (objective: string, extra: Partial<TaskSpec> = {}): TaskSpec => ({
  objective,
  output_spec: "JSON deliverable",
  acceptance: ["done"],
  ...extra,
});

function fixedUsageMock() {
  return new MockAdapter("mock", async () => ({
    text: JSON.stringify({
      status: "complete",
      deliverable: { ok: true },
      assumptions: [],
      needs: [],
      self_check: { passed: true, notes: "" },
    }),
    usage: { input_tokens: 1600, output_tokens: 400 },
  }));
}

function newCoord(mock?: MockAdapter) {
  const { registry } = createDefaultAdapterRegistry();
  const m = mock ?? fixedUsageMock();
  registry.register(m);
  return { c: new SwarmCoordinator({ adapters: registry }), mock: m };
}

async function initWithCheckpoint(c: SwarmCoordinator, checkpoint_path: string, budgets?: Record<string, unknown>) {
  const init = await c.initSwarm({
    request: "Plan a neighborhood bake sale fundraiser",
    specialist_model: { provider: "mock", model: "mock-fast" },
    skip_validation_pings: true,
    checkpoint_path,
    budgets: budgets as never,
  });
  c.submitPlan(makePlan(init.swarm_id, [teamSpec("alpha")]));
  c.spawnTeam(init.swarm_id);
  return init.swarm_id;
}

const readCheckpoint = (name: string) => JSON.parse(fs.readFileSync(path.join(baseDir, name), "utf-8"));
const writeCheckpoint = (name: string, data: unknown) =>
  fs.writeFileSync(path.join(baseDir, name), JSON.stringify(data, null, 2), "utf-8");

describe("Recovery: durable atomic checkpoints", () => {
  it("writes a valid, versioned checkpoint with budget snapshot and no temp leftovers", async () => {
    const { c } = newCoord();
    const swarm_id = await initWithCheckpoint(c, "atomic.json");
    const t = await c.dispatchTask({ swarm_id, team_id: "alpha", specialist_role: "worker", task: spec("work") });
    await c.reviewTask({ swarm_id, task_id: t.task_id, verdict: "accept" });

    const cp = readCheckpoint("atomic.json");
    assert.equal(cp.swarm_id, swarm_id);
    assert.equal(cp.schema_version, CHECKPOINT_SCHEMA_VERSION);
    assert.ok(cp.budget_snapshot, "checkpoint persists a budget snapshot");
    assert.ok(cp.artifacts[t.task_id], "checkpoint persists the accepted artifact");
    assert.equal(cp.tasks[t.task_id].status, "accepted");

    const leftovers = fs.readdirSync(baseDir).filter((f) => f.includes(".tmp-"));
    assert.equal(leftovers.length, 0, "atomic rename must not leave temp files");
  });
});

describe("Recovery: validated restart restores state and budget", () => {
  it("restores accepted tasks, artifacts, consumed messages and budget totals", async () => {
    const { c } = newCoord();
    const swarm_id = await initWithCheckpoint(c, "restore.json");
    const a = await c.dispatchTask({ swarm_id, team_id: "alpha", specialist_role: "worker", task: spec("a") });
    await c.reviewTask({ swarm_id, task_id: a.task_id, verdict: "accept" });
    const b = await c.dispatchTask({ swarm_id, team_id: "alpha", specialist_role: "worker", task: spec("b") });
    await c.reviewTask({ swarm_id, task_id: b.task_id, verdict: "accept" });
    const lead = c.getSwarm(swarm_id).teams.alpha.lead!;
    const worker = c.getSwarm(swarm_id).teams.alpha.specialists[0];
    const msg = c.sendMessage({ swarm_id, from: lead.agent_id, to: worker.agent_id, body: "hello" });
    c.consumeMessages(swarm_id, worker.agent_id);
    const before = c.getBudget(swarm_id);

    const { c: c2, mock: mock2 } = newCoord();
    const sw2 = await c2.resumeSwarm("restore.json");
    assert.equal(sw2.swarm_id, swarm_id);
    assert.equal(sw2.tasks[a.task_id].status, "accepted");
    assert.equal(sw2.tasks[b.task_id].status, "accepted");
    assert.ok(sw2.artifacts![a.task_id] && sw2.artifacts![b.task_id]);
    assert.equal(sw2.blackboard.messages.find((m) => m.message_id === msg.message_id)!.consumed_by, worker.agent_id);

    const after = c2.getBudget(swarm_id);
    assert.equal(after.total_tokens, before.total_tokens, "budget tokens restored exactly");
    assert.equal(after.total_cost, before.total_cost, "budget cost restored exactly");
    assert.deepEqual(after.by_alias, before.by_alias, "per-alias usage restored");
    assert.equal(mock2.calls.length, 0, "resume must not make any provider call");
  });

  it("does not re-execute accepted work on resume or on a subsequent drain", async () => {
    const { c } = newCoord();
    const swarm_id = await initWithCheckpoint(c, "nodup.json");
    const a = await c.dispatchTask({ swarm_id, team_id: "alpha", specialist_role: "worker", task: spec("accepted") });
    await c.reviewTask({ swarm_id, task_id: a.task_id, verdict: "accept" });
    // A queued, never-executed task that should run after recovery.
    await c.dispatchTask({ swarm_id, team_id: "alpha", specialist_role: "worker", task: spec("queued"), execute: false });

    const { c: c2, mock: mock2 } = newCoord();
    const sw2 = await c2.resumeSwarm("nodup.json");
    assert.equal(mock2.calls.length, 0);
    await c2.runQueued(swarm_id);
    assert.equal(sw2.tasks[a.task_id].status, "accepted", "accepted task stays accepted");
    assert.equal(mock2.calls.length, 1, "only the queued task executes after recovery");
    assert.ok(Object.values(sw2.tasks).every((t) => t.status === "accepted" || t.status === "awaiting_review"));
  });

  it("marks an interrupted running task failed and never auto re-runs it", async () => {
    const { c } = newCoord();
    const swarm_id = await initWithCheckpoint(c, "interrupt.json");
    const t = await c.dispatchTask({ swarm_id, team_id: "alpha", specialist_role: "worker", task: spec("work") });
    await c.reviewTask({ swarm_id, task_id: t.task_id, verdict: "accept" });

    // Simulate a crash mid-execution: rewrite the checkpoint with the task running.
    const cp = readCheckpoint("interrupt.json");
    cp.tasks[t.task_id].status = "running";
    delete cp.tasks[t.task_id].envelope;
    delete cp.tasks[t.task_id].produced_by;
    writeCheckpoint("interrupt.json", cp);

    const { c: c2, mock: mock2 } = newCoord();
    const sw2 = await c2.resumeSwarm("interrupt.json");
    const rec = sw2.tasks[t.task_id];
    assert.equal(rec.status, "failed", "interrupted task is marked failed, not silently re-run");
    assert.equal(rec.error?.retryable, true);
    assert.match(rec.error?.message ?? "", /interrupted/i);
    assert.equal(mock2.calls.length, 0, "resume must not re-execute the interrupted task");
    await c2.runQueued(swarm_id);
    assert.equal(mock2.calls.length, 0, "a failed interrupted task is not auto re-dispatched");
    assert.equal(sw2.tasks[t.task_id].status, "failed");
  });

  it("resumes and continues: drain, review and unblock a dependent task", async () => {
    const { c } = newCoord();
    const swarm_id = await initWithCheckpoint(c, "continue.json");
    const a = await c.dispatchTask({ swarm_id, team_id: "alpha", specialist_role: "worker", task: spec("upstream"), execute: false });
    const b = await c.dispatchTask({ swarm_id, team_id: "alpha", specialist_role: "worker", task: spec("downstream", { depends_on: [a.task_id] }) });
    assert.equal(b.status, "pending_deps");

    const { c: c2, mock: mock2 } = newCoord();
    const sw2 = await c2.resumeSwarm("continue.json");
    assert.equal(sw2.tasks[b.task_id].status, "pending_deps");
    await c2.runQueued(swarm_id);
    assert.equal(sw2.tasks[a.task_id].status, "awaiting_review");
    assert.equal(sw2.tasks[b.task_id].status, "pending_deps", "dependent still waits for acceptance");
    await c2.reviewTask({ swarm_id, task_id: a.task_id, verdict: "accept" });
    const executed = await waitFor(() => ["awaiting_review", "accepted"].includes(sw2.tasks[b.task_id].status));
    assert.ok(executed, "dependent auto-executes after acceptance on the recovered swarm");
    assert.ok(mock2.calls.some((x) => x.ctx.task_id === b.task_id));
  });
});

describe("Recovery: checkpoint validation rejects malformed or unsafe input", () => {
  it("rejects invalid JSON", async () => {
    fs.writeFileSync(path.join(baseDir, "bad.json"), "this is not json", "utf-8");
    const { c } = newCoord();
    await assert.rejects(() => c.resumeSwarm("bad.json"), /not valid JSON/);
  });

  it("rejects a checkpoint missing required fields", async () => {
    const { c } = newCoord();
    const swarm_id = await initWithCheckpoint(c, "missing.json");
    await c.dispatchTask({ swarm_id, team_id: "alpha", specialist_role: "worker", task: spec("work") });
    const cp = readCheckpoint("missing.json");
    delete cp.tasks;
    writeCheckpoint("missing.json", cp);
    const { c: c2 } = newCoord();
    await assert.rejects(() => c2.resumeSwarm("missing.json"), /missing required field/);
  });

  it("rejects a newer unsupported schema version", async () => {
    const { c } = newCoord();
    const swarm_id = await initWithCheckpoint(c, "future.json");
    await c.dispatchTask({ swarm_id, team_id: "alpha", specialist_role: "worker", task: spec("work") });
    const cp = readCheckpoint("future.json");
    cp.schema_version = CHECKPOINT_SCHEMA_VERSION + 1;
    writeCheckpoint("future.json", cp);
    const { c: c2 } = newCoord();
    await assert.rejects(() => c2.resumeSwarm("future.json"), /newer than supported/);
  });

  it("rejects paths escaping the checkpoint directory and non-.json paths", async () => {
    const { c } = newCoord();
    await assert.rejects(() => c.resumeSwarm("../escape.json"), /must stay inside/);
    await assert.rejects(() => c.resumeSwarm("notjson.txt"), /must end with .json/);
  });
});

it("redacts checkpoint leaves and keys without breaking resume", async () => {
  const { c } = newCoord();
  const swarm_id = await initWithCheckpoint(c, "redacted.json");
  const t = await c.dispatchTask({ swarm_id, team_id: "alpha", specialist_role: "worker", task: spec("work") });
  const secret = "fake".repeat(5);
  t.envelope!.deliverable = { ["token: " + secret]: [false, null, 3, "token: " + secret] };
  await c.reviewTask({ swarm_id, task_id: t.task_id, verdict: "accept" });
  assert.ok(!JSON.stringify(readCheckpoint("redacted.json")).includes(secret));
  const sw = await newCoord().c.resumeSwarm("redacted.json");
  const values = Object.values(sw.tasks[t.task_id].envelope!.deliverable!)[0];
  assert.deepEqual(values.slice(0, 3), [false, null, 3]);
  assert.match(values[3], /REDACTED/);
});

it("checks output patterns in plans, manual dispatch and resumed tasks", async () => {
  const { c } = newCoord();
  const swarm_id = await initWithCheckpoint(c, "patterns.json");
  const output_schema = { pattern: "(?=unsafe)" };
  const args = { swarm_id, team_id: "alpha", specialist_role: "worker", execute: false };
  await assert.rejects(c.dispatchTask({ ...args, task: { ...spec("work"), output_schema } }), /RE2/);
  const t = await c.dispatchTask({ ...args, task: spec("work") });
  const cp = readCheckpoint("patterns.json");
  cp.blackboard.plan.style_guide.output_schema = output_schema;
  assert.match(c.previewPlan(swarm_id, cp.blackboard.plan).errors.join(" "), /RE2/);
  writeCheckpoint("patterns.json", cp);
  await assert.rejects(newCoord().c.resumeSwarm("patterns.json"), /RE2/);
  delete cp.blackboard.plan.style_guide.output_schema;
  cp.tasks[t.task_id].spec.output_schema = output_schema;
  writeCheckpoint("patterns.json", cp);
  await assert.rejects(newCoord().c.resumeSwarm("patterns.json"), /RE2/);
});

it("enforces numeric ceilings on init, model registration and resume", async () => {
  const { c } = newCoord();
  const args = { request: "test", skip_validation_pings: true, specialist_model: { provider: "mock", model: "test" } };
  for (const key of ["max_teams", "max_specialists_per_team", "max_concurrent_specialists",
    "max_review_rounds", "token_budget_total", "timeout_seconds_per_task", "max_tool_iterations"]) {
    await assert.rejects(c.initSwarm({ ...args, limits: { [key]: 1e9 } }), new RegExp(key));
  }
  await assert.rejects(c.registerModel("bad", { provider: "mock", model: "test", limits: { max_concurrent: 1e9 } }), /max_concurrent/);
  await initWithCheckpoint(c, "limits.json");
  const cp = readCheckpoint("limits.json");
  cp.limits.max_teams = 1e9;
  writeCheckpoint("limits.json", cp);
  await assert.rejects(newCoord().c.resumeSwarm("limits.json"), /max_teams/);
});

it("expires old finals, preserves open work and allows checkpoint recovery", async () => {
  const { c } = newCoord();
  const open = await initWithCheckpoint(c, "open.json");
  const first = await initWithCheckpoint(c, "old.json");
  const queued = await c.dispatchTask({ swarm_id: open, team_id: "alpha", specialist_role: "worker", task: spec("later"), execute: false });
  c.terminateSwarm(first);
  for (let i = 0; i < 128; i++) {
    const { swarm_id } = await c.initSwarm({ request: "test", skip_validation_pings: true, specialist_model: { provider: "mock", model: "test" } });
    c.terminateSwarm(swarm_id);
  }
  assert.equal(c.listSwarms().length, 129);
  assert.equal(c.getSwarm(open).tasks[queued.task_id].status, "queued");
  assert.throws(() => c.getSwarm(first), /swarm_resume/);
  assert.equal((await c.resumeSwarm("old.json")).swarm_id, first);
  assert.equal(c.listSwarms().length, 129);
});
