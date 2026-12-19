/**
 * Single-host checkpoint ownership across init AND resume (extends the
 * resume-only lock from checkpoint-durability): a child process running the
 * real coordinator holds the INIT lock while alive — even frozen mid-write —
 * and a competing resumer is rejected without reading or mutating anything;
 * after the owner dies, recovery reads the latest committed state under the
 * lock. initSwarm never overwrites an existing checkpoint. A superseded
 * same-pid coordinator (fresh-server takeover) can no longer write, while
 * intentional same-process recovery keeps working and accepted work is never
 * duplicated. Failed validation releases the lock without touching the prior
 * checkpoint.
 *
 * Only the test's OWN spawned children are ever killed; every run uses a
 * unique temp checkpoint directory. No network, no live providers. The lock is
 * local-machine only (pid liveness + per-acquire tokens), not a distributed
 * lock.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDefaultAdapterRegistry, MockAdapter } from "../src/adapters/index.js";
import { SwarmCoordinator } from "../src/swarm/coordinator.js";
import { checkpointLockPath } from "../src/swarm/checkpoint-store.js";
import { OWN_A_ID, OWN_B_ID, OWN_C_ID, OWN_USAGE } from "./checkpoint-ownership-child.js";
import type { PlannedTeam, SwarmPlan, TaskSpec } from "../src/types.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TSX_PACKAGE = path.join(REPO_ROOT, "node_modules", "tsx");
const CHILD_SCRIPT = path.join(REPO_ROOT, "tests", "checkpoint-ownership-child.ts");

const dirs: string[] = [];
const children: ChildProcess[] = [];
after(async () => {
  // Await the kills before removing dirs: a child dying mid-checkpoint could
  // still hold an open temp-file handle when rmSync runs.
  const exits: Promise<void>[] = [];
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      exits.push(new Promise<void>((r) => child.once("exit", () => r())));
      child.kill("SIGKILL");
    }
  }
  await Promise.all(exits);
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const sha = (b: Buffer): string => crypto.createHash("sha256").update(b).digest("hex");

function uniqueDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = dir;
  return dir;
}

function countingCoord() {
  const mock = new MockAdapter("mock", async () => {
    const envelope = {
      status: "complete",
      deliverable: { marker: "ARTIFACT:ownership" },
      assumptions: [],
      needs: [],
      self_check: { passed: true, notes: "ok" },
    };
    return { text: JSON.stringify(envelope), json: envelope, usage: OWN_USAGE };
  });
  const { registry } = createDefaultAdapterRegistry();
  registry.register(mock);
  return { c: new SwarmCoordinator({ adapters: registry }), mock };
}

const spec = (objective: string, extra: Partial<TaskSpec> = {}): TaskSpec => ({
  objective,
  output_spec: "JSON deliverable",
  acceptance: ["done"],
  ...extra,
});

function makePlan(swarm_id: string): SwarmPlan {
  const team: PlannedTeam = {
    team_id: "alpha",
    lead_title: "alpha lead",
    mandate: "alpha mandate",
    specialists: [{ role_id: "worker", count: 1 }],
    consumes: [],
    produces: [],
    optional: false,
  };
  return {
    swarm_id,
    domain: "test",
    complexity: "S",
    deliverables: [],
    teams: [team],
    contracts: [],
    integration_order: ["alpha"],
    gates: [],
    style_guide: {},
  };
}

const initInput = (name: string) => ({
  request: "Plan a neighborhood bake sale fundraiser",
  specialist_model: { provider: "mock", model: "mock-fast" },
  skip_validation_pings: true,
  checkpoint_path: name,
  budgets: { token_budget_total: 200000, cost_ceiling: 1000 },
});

/** Parent-side coordinator that creates the committed checkpoint: A accepted. */
async function setupCommitted(dir: string, name: string) {
  const { c, mock } = countingCoord();
  const init = await c.initSwarm(initInput(name));
  c.submitPlan(makePlan(init.swarm_id));
  c.spawnTeam(init.swarm_id);
  const a = await c.dispatchTask({
    swarm_id: init.swarm_id, team_id: "alpha", specialist_role: "worker",
    task: spec("owned accepted work"), task_id: OWN_A_ID,
  });
  assert.equal(a.status, "awaiting_review");
  await c.reviewTask({ swarm_id: init.swarm_id, task_id: OWN_A_ID, verdict: "accept" });
  return { c, mock, swarm_id: init.swarm_id, cpPath: path.join(dir, name) };
}

interface ChildHandle {
  child: ChildProcess;
  lines: string[];
  stderr: string[];
  exited: Promise<{ code: number | null; signal: string | null }>;
}

function spawnChild(dir: string, name: string, mode: string): ChildHandle {
  assert.ok(fs.existsSync(TSX_PACKAGE), "tsx must be installed");
  // Spawn DIRECTLY via the tsx loader, not the tsx CLI: the CLI forks a
  // grandchild and SIGKILL on the wrapper would orphan the real coordinator on
  // Windows. The killed process must be the one holding the ownership lock.
  const child = spawn(process.execPath, ["--import", "tsx", CHILD_SCRIPT, name, mode], {
    cwd: REPO_ROOT,
    env: { ...process.env, BUILDING_BLOCKS_CHECKPOINT_DIR: dir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  const lines: string[] = [];
  const stderr: string[] = [];
  let buf = "";
  child.stdout!.on("data", (d) => {
    buf += String(d);
    let idx: number;
    while ((idx = buf.indexOf("\n")) !== -1) {
      lines.push(buf.slice(0, idx).trim());
      buf = buf.slice(idx + 1);
    }
  });
  child.stderr!.on("data", (d) => stderr.push(String(d)));
  const exited = new Promise<{ code: number | null; signal: string | null }>((r) =>
    child.once("exit", (code, signal) => r({ code, signal }))
  );
  return { child, lines, stderr, exited };
}

/** Resolve when the child prints a line with one of the prefixes (its barrier). */
async function waitForLine(h: ChildHandle, prefixes: string[], timeoutMs = 30000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = h.lines.find((l) => prefixes.some((p) => l.startsWith(p)));
    if (found) return found;
    if (h.child.exitCode !== null || h.child.signalCode !== null) {
      throw new Error(`child exited (code=${h.child.exitCode}, signal=${h.child.signalCode}) before ${prefixes.join("|")}. stderr: ${h.stderr.join("")}`);
    }
    if (Date.now() >= deadline) {
      h.child.kill("SIGKILL");
      throw new Error(`child never printed ${prefixes.join("|")}. stderr: ${h.stderr.join("")}`);
    }
    await sleep(5);
  }
}

/** Hard-kill ONLY our own spawned test child and wait until it is dead. */
async function killOwnChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  child.kill("SIGKILL");
  await exited;
  assert.ok(child.exitCode !== null || child.signalCode !== null, "killed child must be dead");
}

const tmpsFor = (dir: string, name: string): string[] => fs.readdirSync(dir).filter((f) => f.startsWith(`${name}.tmp-`));
const readLock = (cpPath: string) => JSON.parse(fs.readFileSync(checkpointLockPath(cpPath), "utf-8"));

describe("Checkpoint ownership: initializer vs resumer across processes", () => {
  it("a live initializer's lock rejects a competing resumer without mutation; after the owner dies the resumer recovers the latest committed state", async () => {
    const dir = uniqueDir("bb-own-holder-");
    const name = `holder-${crypto.randomUUID().slice(0, 8)}.json`;
    const h = spawnChild(dir, name, "holder");
    const cpPath = path.join(dir, name);
    try {
      const ready = await waitForLine(h, ["READY "]);
      const [, pidStr, childSwarmId] = ready.split(" ");
      assert.equal(Number(pidStr), h.child.pid);

      // initSwarm recorded ownership: the initializer holds the lock.
      const lock1 = readLock(cpPath);
      assert.equal(lock1.pid, h.child.pid, "initSwarm must acquire the ownership lock");
      const bytesBefore = fs.readFileSync(cpPath);

      // A competing resumer in THIS process is refused before reading or
      // mutating anything: no rewrite, no lock theft, no directory change.
      const listingBefore = fs.readdirSync(dir).sort();
      const { c, mock } = countingCoord();
      await assert.rejects(() => c.resumeSwarm(cpPath), /locked by live process/);
      assert.deepEqual(fs.readFileSync(cpPath), bytesBefore, "rejected resume must not rewrite the checkpoint");
      const lockAfter = readLock(cpPath);
      assert.equal(lockAfter.pid, h.child.pid);
      assert.equal(lockAfter.token, lock1.token, "rejected resume must not steal the lock");
      assert.deepEqual(fs.readdirSync(dir).sort(), listingBefore, "rejected resume has no side effects");
      assert.equal(mock.calls.length, 0);

      // Kill the owner: its lock goes stale and the resumer recovers the
      // latest committed state (A accepted), read under the lock.
      await killOwnChild(h.child);
      const sw = await c.resumeSwarm(cpPath);
      assert.equal(sw.swarm_id, childSwarmId);
      assert.deepEqual(Object.keys(sw.tasks), [OWN_A_ID]);
      assert.equal(sw.tasks[OWN_A_ID].status, "accepted");
      assert.equal(c.getBudget(sw.swarm_id).total_tokens, OWN_USAGE.input_tokens + OWN_USAGE.output_tokens);
      assert.equal(mock.calls.length, 0, "resume makes zero provider calls");
      const lock2 = readLock(cpPath);
      assert.equal(lock2.pid, process.pid, "stale init lock reclaimed by the resumer");
      assert.notEqual(lock2.token, lock1.token);
      assert.equal(fs.readdirSync(dir).filter((f) => f.includes(".steal") || f.includes(".lock.tmp-")).length, 0);
      assert.equal(tmpsFor(dir, name).length, 0, "resume sweeps any orphan left by the killed owner");

      // No duplicate accepted work: a drain replays nothing, and new work
      // dispatched on the recovered swarm executes exactly once.
      await c.runQueued(sw.swarm_id);
      assert.equal(mock.calls.length, 0, "drain replays nothing: only accepted work is committed");
      await c.dispatchTask({
        swarm_id: sw.swarm_id, team_id: "alpha", specialist_role: "worker",
        task: spec("post-recovery work"), task_id: OWN_B_ID, execute: false,
      });
      await c.runQueued(sw.swarm_id);
      assert.equal(mock.calls.length, 1, "only the new queued task executes after recovery");
      assert.equal(mock.calls[0].ctx.task_id, OWN_B_ID);
      assert.equal(sw.tasks[OWN_A_ID].status, "accepted");
    } finally {
      await killOwnChild(h.child).catch(() => {});
    }
  });

  it("a child writer frozen MID-WRITE under the init lock still excludes the resumer; the prior checkpoint survives byte-identical and recoverable", async () => {
    const dir = uniqueDir("bb-own-writer-");
    const name = `writer-${crypto.randomUUID().slice(0, 8)}.json`;
    const h = spawnChild(dir, name, "writer");
    const cpPath = path.join(dir, name);
    try {
      const priorLine = await waitForLine(h, ["PRIOR "]);
      const priorSha = priorLine.slice("PRIOR ".length).trim();
      const priorBytes = fs.readFileSync(cpPath);
      assert.equal(sha(priorBytes), priorSha, "parent's independent snapshot matches the child's PRIOR hash");
      const barrierLine = await waitForLine(h, ["BARRIER "]);
      const b = JSON.parse(barrierLine.slice("BARRIER ".length)) as {
        pid: number; events: string[]; target_sha: string; prior_sha: string; written_bytes: number; full_bytes: number;
      };
      assert.equal(b.pid, h.child.pid);
      assert.ok(b.events.includes("open") && b.events.includes("write-partial"), "froze inside the partial write");
      assert.ok(!b.events.includes("fsync") && !b.events.includes("rename-attempted"), "kill window is pre-fsync/pre-rename");
      assert.ok(b.written_bytes < b.full_bytes);
      assert.equal(b.target_sha, priorSha, "at the barrier the committed file is still the prior checkpoint");
      assert.equal(h.child.exitCode, null, "child must still be running (holding the init lock)");

      // The competing resumer is refused even though a valid checkpoint exists
      // on disk: the INIT lock, not the file's readability, arbitrates.
      const lock1 = readLock(cpPath);
      assert.equal(lock1.pid, h.child.pid);
      const { c, mock } = countingCoord();
      await assert.rejects(() => c.resumeSwarm(cpPath), /locked by live process/);
      assert.deepEqual(fs.readFileSync(cpPath), priorBytes, "rejected resume must not rewrite the checkpoint");
      assert.equal(readLock(cpPath).token, lock1.token, "rejected resume must not steal the lock");

      await killOwnChild(h.child);
      assert.deepEqual(fs.readFileSync(cpPath), priorBytes, "mid-write kill leaves the prior checkpoint byte-identical");
      const frozen = tmpsFor(dir, name).filter((f) => f.startsWith(`${name}.tmp-${h.child.pid}-`));
      assert.ok(frozen.length >= 1, "the frozen write left an orphan temp carrying the writer pid");
      const partial = frozen.map((f) => fs.readFileSync(path.join(dir, f))).find((buf) => buf.length === b.written_bytes);
      assert.ok(partial, "orphan holds exactly the partial write");
      assert.throws(() => JSON.parse(partial.toString("utf-8")), "truncated temp is not valid JSON");

      // Recovery reads the committed file under the reclaimed lock: A only,
      // never the never-committed B from the orphan.
      const sw = await c.resumeSwarm(cpPath);
      assert.deepEqual(Object.keys(sw.tasks), [OWN_A_ID], "never-committed task B must not leak in from the orphan");
      assert.equal(sw.tasks[OWN_A_ID].status, "accepted");
      assert.equal(c.getBudget(sw.swarm_id).total_tokens, OWN_USAGE.input_tokens + OWN_USAGE.output_tokens);
      assert.equal(mock.calls.length, 0, "resume makes zero provider calls");
      assert.equal(tmpsFor(dir, name).length, 0, "resume sweeps the crashed writer's orphan temp");
      assert.equal(readLock(cpPath).pid, process.pid);
      await c.runQueued(sw.swarm_id);
      assert.equal(mock.calls.length, 0, "drain replays nothing: accepted work is never re-executed");
      assert.equal(sw.tasks[OWN_A_ID].status, "accepted");
    } finally {
      await killOwnChild(h.child).catch(() => {});
    }
  });

  it("initSwarm refuses a live owner's checkpoint and never overwrites an existing one; resume still recovers it", async () => {
    const dir = uniqueDir("bb-own-init-");
    const name = `init-${crypto.randomUUID().slice(0, 8)}.json`;
    const h = spawnChild(dir, name, "holder");
    const cpPath = path.join(dir, name);
    try {
      await waitForLine(h, ["READY "]);
      const bytesBefore = fs.readFileSync(cpPath);
      const lock1 = readLock(cpPath);

      // initializer vs initializer: the live owner's lock rejects the second init.
      const { c, mock } = countingCoord();
      await assert.rejects(() => c.initSwarm(initInput(name)), /locked by live process/);
      assert.deepEqual(fs.readFileSync(cpPath), bytesBefore, "rejected init must not overwrite the checkpoint");
      assert.equal(readLock(cpPath).pid, h.child.pid);
      assert.equal(readLock(cpPath).token, lock1.token);

      await killOwnChild(h.child);
      const listingAfterKill = fs.readdirSync(dir).sort();

      // No destructive overwrite even with the owner dead: an existing
      // checkpoint belongs to a prior run; init releases the lock it acquired
      // and changes nothing else (any kill-window orphan predates the attempt).
      await assert.rejects(() => c.initSwarm(initInput(name)), /already exists/);
      assert.deepEqual(fs.readFileSync(cpPath), bytesBefore, "refused init must leave the prior checkpoint byte-identical");
      assert.ok(!fs.existsSync(checkpointLockPath(cpPath)), "refused init must not leave a lock behind");
      assert.deepEqual(
        fs.readdirSync(dir).sort(),
        listingAfterKill.filter((f) => f !== `${name}.lock`),
        "refused init removes only the lock it acquired; no new temp/steal residue"
      );
      assert.equal(mock.calls.length, 0);

      // The prior run stays recoverable, and the sweep clears kill-window orphans.
      const sw = await c.resumeSwarm(cpPath);
      assert.equal(sw.tasks[OWN_A_ID].status, "accepted");
      assert.equal(mock.calls.length, 0, "resume makes zero provider calls");
      assert.equal(readLock(cpPath).pid, process.pid);
      assert.equal(tmpsFor(dir, name).length, 0, "resume sweeps any orphan left by the killed owner");
      assert.equal(fs.readdirSync(dir).filter((f) => f.includes(".steal") || f.includes(".lock.tmp-")).length, 0);
    } finally {
      await killOwnChild(h.child).catch(() => {});
    }
  });
});

describe("Checkpoint ownership: stale same-pid writer guard", () => {
  it("a superseded coordinator cannot write after a fresh same-process takeover; intentional recovery works and accepted work is never duplicated", async () => {
    const dir = uniqueDir("bb-own-stale-");
    const name = `stale-${crypto.randomUUID().slice(0, 8)}.json`;
    const { c: c1, mock: mock1, swarm_id, cpPath } = await setupCommitted(dir, name);

    // init acquired ownership in this process.
    const lock1 = readLock(cpPath);
    assert.equal(lock1.pid, process.pid, "initSwarm records ownership");

    // Fresh coordinator, SAME process: intentional recovery handoff takes over.
    const { c: c2, mock: mock2 } = countingCoord();
    const sw2 = await c2.resumeSwarm(cpPath);
    assert.equal(sw2.swarm_id, swarm_id);
    const lock2 = readLock(cpPath);
    assert.equal(lock2.pid, process.pid);
    assert.notEqual(lock2.token, lock1.token, "takeover re-stamps the token");
    const bytesAfterTakeover = fs.readFileSync(cpPath);

    // The superseded coordinator's late write is refused: pid alone matches,
    // but the token no longer does. No clobber, no lock theft.
    await assert.rejects(
      () => c1.dispatchTask({
        swarm_id, team_id: "alpha", specialist_role: "worker",
        task: spec("stale probe"), task_id: "task_stale_probe", execute: false,
      }),
      /ownership lost/
    );
    assert.deepEqual(fs.readFileSync(cpPath), bytesAfterTakeover, "stale writer must not clobber the new owner's state");
    assert.equal(readLock(cpPath).token, lock2.token, "stale writer must not touch the lock");
    assert.equal(tmpsFor(dir, name).length, 0, "stale writer leaves no temp residue");

    // The new owner continues normally; accepted work is never re-executed.
    await c2.dispatchTask({
      swarm_id, team_id: "alpha", specialist_role: "worker",
      task: spec("new owner work"), task_id: OWN_B_ID, execute: false,
    });
    await c2.runQueued(swarm_id);
    assert.equal(mock2.calls.length, 1, "only the new queued task executes");
    assert.equal(mock2.calls[0].ctx.task_id, OWN_B_ID);
    await c2.reviewTask({ swarm_id, task_id: OWN_B_ID, verdict: "accept" });
    assert.equal(sw2.tasks[OWN_A_ID].status, "accepted");

    // A third coordinator takes over; the second is now stale in turn.
    const { c: c3, mock: mock3 } = countingCoord();
    const sw3 = await c3.resumeSwarm(cpPath);
    assert.deepEqual(Object.keys(sw3.tasks).sort(), [OWN_A_ID, OWN_B_ID].sort());
    assert.equal(sw3.tasks[OWN_A_ID].status, "accepted");
    assert.equal(sw3.tasks[OWN_B_ID].status, "accepted");
    assert.equal(mock3.calls.length, 0, "resume makes zero provider calls");
    await c3.runQueued(swarm_id);
    assert.equal(mock3.calls.length, 0, "drain replays nothing: all work is accepted");
    await assert.rejects(
      () => c2.dispatchTask({
        swarm_id, team_id: "alpha", specialist_role: "worker",
        task: spec("stale probe 2"), task_id: "task_stale_probe2", execute: false,
      }),
      /ownership lost/
    );

    // Intentional same-process recovery by the SAME coordinator still works:
    // re-resume re-stamps its token and its writes are accepted again.
    const lockBefore = readLock(cpPath);
    await c3.resumeSwarm(cpPath);
    assert.notEqual(readLock(cpPath).token, lockBefore.token, "re-resume re-stamps the token");
    await c3.dispatchTask({
      swarm_id, team_id: "alpha", specialist_role: "worker",
      task: spec("recovered owner work"), task_id: OWN_C_ID, execute: false,
    });
    const finalCp = JSON.parse(fs.readFileSync(cpPath, "utf-8"));
    assert.equal(finalCp.tasks[OWN_C_ID].status, "queued", "the current owner's writes persist");

    // Across the whole chain, accepted task A executed exactly once.
    const aCalls = [...mock1.calls, ...mock2.calls, ...mock3.calls].filter((x) => x.ctx.task_id === OWN_A_ID);
    assert.equal(aCalls.length, 1, "accepted work is never duplicated across takeovers");
  });

  it("failed validation under the lock releases it and never mutates the prior checkpoint", async () => {
    const dir = uniqueDir("bb-own-release-");
    const name = `good-${crypto.randomUUID().slice(0, 8)}.json`;
    const { swarm_id, cpPath } = await setupCommitted(dir, name);
    const goodBytes = fs.readFileSync(cpPath);

    // Invalid JSON: the lock acquired for the attempt is released on failure.
    const badPath = path.join(dir, "bad.json");
    fs.writeFileSync(badPath, "this is not json");
    const { c } = countingCoord();
    await assert.rejects(() => c.resumeSwarm("bad.json"), /not valid JSON/);
    assert.ok(!fs.existsSync(checkpointLockPath(badPath)), "failed validation must not leave a lock");
    assert.equal(fs.readdirSync(dir).filter((f) => f.includes(".tmp-") || f.includes(".steal")).length, 0);

    // Structurally invalid: same release, and the file itself is untouched.
    const missingPath = path.join(dir, "missing.json");
    const missingBytes = Buffer.from(JSON.stringify({ swarm_id: "sw_incomplete" }));
    fs.writeFileSync(missingPath, missingBytes);
    await assert.rejects(() => c.resumeSwarm("missing.json"), /missing required field/);
    assert.ok(!fs.existsSync(checkpointLockPath(missingPath)), "failed validation must not leave a lock");
    assert.deepEqual(fs.readFileSync(missingPath), missingBytes, "rejected resume must not rewrite the checkpoint");
    assert.deepEqual(fs.readFileSync(cpPath), goodBytes, "the valid prior checkpoint is untouched");

    // No lingering lock: once the content is valid, resume acquires cleanly.
    fs.writeFileSync(badPath, goodBytes);
    const { c: c2, mock } = countingCoord();
    const sw = await c2.resumeSwarm("bad.json");
    assert.equal(sw.swarm_id, swarm_id);
    assert.equal(sw.tasks[OWN_A_ID].status, "accepted");
    assert.equal(mock.calls.length, 0);
    assert.equal(readLock(badPath).pid, process.pid);
  });
});
