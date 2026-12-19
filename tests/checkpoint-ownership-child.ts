/**
 * Checkpoint-ownership child fixture (NOT a test file): runs a real
 * SwarmCoordinator with an offline MockAdapter so the parent test can prove
 * init-side ownership deterministically:
 *
 *   mode "holder" — initializes a swarm (acquiring the INIT ownership lock),
 *                   commits accepted task A, prints READY and hangs alive,
 *                   holding the lock until the parent kills it. No eligible
 *                   queued work is left, so the holder is idle: no checkpoint
 *                   write can race the parent's reads or the kill.
 *   mode "writer" — same committed state, then freezes THIS process inside the
 *                   NEXT checkpoint write (the one containing task B), after
 *                   writing only half the serialization (pre-fsync,
 *                   pre-rename). The committed checkpoint stays the prior one
 *                   while the initializer's lock is still held.
 *
 * The fs wrappers are fault injection local to this child process; production
 * code carries no test hooks. stdout lines are written synchronously
 * (fs.writeSync) because the barrier freezes the event loop before any async
 * pipe flush could run.
 *
 * argv[2] = checkpoint file name inside BUILDING_BLOCKS_CHECKPOINT_DIR.
 * argv[3] = mode. Errors go to stderr.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDefaultAdapterRegistry, MockAdapter } from "../src/adapters/index.js";
import { SwarmCoordinator } from "../src/swarm/coordinator.js";
import type { PlannedTeam, SwarmPlan, TaskSpec } from "../src/types.js";

export const OWN_A_ID = "task_own_a";
export const OWN_B_ID = "task_own_b";
export const OWN_C_ID = "task_own_c";
export const OWN_USAGE = { input_tokens: 1600, output_tokens: 400 };

const sha = (b: Buffer): string => crypto.createHash("sha256").update(b).digest("hex");
const out = (line: string): void => {
  fs.writeSync(1, `${line}\n`);
};

/** Freeze the process synchronously until the parent kills it. */
function freezeForever(): never {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  for (;;) Atomics.wait(buf, 0, 0, 2147483647);
}

function envelope() {
  return {
    status: "complete",
    deliverable: { marker: "ARTIFACT:ownership" },
    assumptions: [],
    needs: [],
    self_check: { passed: true, notes: "ok" },
  };
}

function newCoordinator(): SwarmCoordinator {
  const mock = new MockAdapter("mock", async () => {
    const env = envelope();
    return { text: JSON.stringify(env), json: env, usage: OWN_USAGE };
  });
  const { registry } = createDefaultAdapterRegistry();
  registry.register(mock);
  return new SwarmCoordinator({ adapters: registry });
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

/** Committed state shared by both modes: A accepted, nothing eligible queued. */
async function setupCommitted(checkpointName: string): Promise<{ c: SwarmCoordinator; swarm_id: string }> {
  const c = newCoordinator();
  const init = await c.initSwarm({
    request: "Plan a neighborhood bake sale fundraiser",
    specialist_model: { provider: "mock", model: "mock-fast" },
    skip_validation_pings: true,
    checkpoint_path: checkpointName,
    budgets: { token_budget_total: 200000, cost_ceiling: 1000 },
  });
  c.submitPlan(makePlan(init.swarm_id));
  c.spawnTeam(init.swarm_id);
  const a = await c.dispatchTask({
    swarm_id: init.swarm_id, team_id: "alpha", specialist_role: "worker",
    task: spec("owned accepted work"), task_id: OWN_A_ID,
  });
  if (a.status !== "awaiting_review") throw new Error(`task A did not settle: ${a.status}`);
  await c.reviewTask({ swarm_id: init.swarm_id, task_id: OWN_A_ID, verdict: "accept" });
  // Ensure the scheduler pump from dispatchTask finishes its trailing checkpoint
  // before the child signals READY and goes idle.
  await c.runQueued(init.swarm_id);
  return { c, swarm_id: init.swarm_id };
}

async function holderMode(checkpointName: string): Promise<void> {
  const { swarm_id } = await setupCommitted(checkpointName);
  out(`READY ${process.pid} ${swarm_id}`);
  // Ref'd handle keeps the loop alive so the child deterministically holds
  // the init lock until the parent kills it (a pending promise alone exits).
  setInterval(() => {}, 1 << 30);
  await new Promise<never>(() => {});
}

async function writerMode(checkpointName: string, cpPath: string): Promise<void> {
  const realOpen = fs.openSync;
  const realWriteFile = fs.writeFileSync;
  const realFsync = fs.fsyncSync;
  const realClose = fs.closeSync;
  const realRename = fs.renameSync;

  const tmpByFd = new Map<number, string>();
  const tmpPaths = new Set<string>();
  const eventsByTmp = new Map<string, string[]>();
  let armed = false;
  let priorSha = "";
  let writtenBytes = 0;
  let fullBytes = 0;
  const ev = (tmp: string, op: string): void => {
    const list = eventsByTmp.get(tmp);
    if (list) list.push(op);
  };

  function barrier(tmp: string): never {
    const payload = {
      mode: "partial",
      pid: process.pid,
      tmp: path.basename(tmp),
      events: eventsByTmp.get(tmp) ?? [],
      target_sha: sha(fs.readFileSync(cpPath)),
      prior_sha: priorSha,
      written_bytes: writtenBytes,
      full_bytes: fullBytes,
    };
    out(`BARRIER ${JSON.stringify(payload)}`);
    freezeForever();
  }

  fs.openSync = ((p: unknown, flags: unknown, m?: unknown) => {
    const fd = realOpen(p as fs.PathLike, flags as fs.OpenFlags, m as fs.Mode);
    if (typeof p === "string" && p.startsWith(`${cpPath}.tmp-`)) {
      tmpByFd.set(fd, p);
      tmpPaths.add(p);
      eventsByTmp.set(p, []);
      ev(p, "open");
    }
    return fd;
  }) as typeof fs.openSync;

  fs.writeFileSync = ((file: unknown, data: unknown, options?: unknown) => {
    const tmp = typeof file === "number" ? tmpByFd.get(file) : undefined;
    const text = String(data);
    if (tmp && armed && text.includes(`"${OWN_B_ID}"`)) {
      const half = text.slice(0, Math.floor(text.length / 2));
      writtenBytes = Buffer.byteLength(half, "utf-8");
      fullBytes = Buffer.byteLength(text, "utf-8");
      realWriteFile(file as number, half, options as fs.WriteFileOptions);
      ev(tmp, "write-partial");
      barrier(tmp);
    }
    const r = realWriteFile(file as fs.PathOrFileDescriptor, data as string | NodeJS.ArrayBufferView, options as fs.WriteFileOptions);
    if (tmp) ev(tmp, "write");
    return r;
  }) as typeof fs.writeFileSync;

  fs.fsyncSync = ((fd: number) => {
    const r = realFsync(fd);
    const tmp = tmpByFd.get(fd);
    if (tmp) ev(tmp, "fsync");
    return r;
  }) as typeof fs.fsyncSync;

  fs.closeSync = ((fd: number) => {
    const r = realClose(fd);
    const tmp = tmpByFd.get(fd);
    if (tmp) ev(tmp, "close");
    return r;
  }) as typeof fs.closeSync;

  fs.renameSync = ((oldPath: unknown, newPath: unknown) => {
    const src = String(oldPath);
    if (tmpPaths.has(src)) {
      const events = eventsByTmp.get(src) ?? [];
      if (!events.includes("fsync")) {
        fs.writeSync(2, "ORDER VIOLATION: rename attempted before fsync of the temp file\n");
        process.exit(3);
      }
      if (String(newPath) !== cpPath) {
        fs.writeSync(2, `TARGET VIOLATION: rename target ${String(newPath)} is not the checkpoint\n`);
        process.exit(4);
      }
      ev(src, "rename-attempted");
      ev(src, "rename");
    }
    return realRename(oldPath as fs.PathLike, newPath as fs.PathLike);
  }) as typeof fs.renameSync;

  const { c, swarm_id } = await setupCommitted(checkpointName);
  // The committed checkpoint now holds exactly the accepted-A state. Signal
  // the parent an independent hash, then arm: the NEXT write (task B) freezes.
  priorSha = sha(fs.readFileSync(cpPath));
  out(`PRIOR ${priorSha}`);
  armed = true;
  await c.dispatchTask({
    swarm_id, team_id: "alpha", specialist_role: "worker",
    task: spec("never-committed work"), task_id: OWN_B_ID, execute: false,
  });
  throw new Error("barrier write completed unexpectedly");
}

async function main(): Promise<void> {
  const checkpointName = process.argv[2];
  const mode = process.argv[3];
  const baseDir = process.env.BUILDING_BLOCKS_CHECKPOINT_DIR;
  if (!checkpointName || !mode || !baseDir) {
    fs.writeSync(2, "checkpoint-ownership-child requires argv[2]=name, argv[3]=mode, BUILDING_BLOCKS_CHECKPOINT_DIR\n");
    process.exit(1);
  }
  const cpPath = path.join(baseDir, checkpointName);
  if (mode === "holder") {
    await holderMode(checkpointName);
  } else if (mode === "writer") {
    await writerMode(checkpointName, cpPath);
  } else {
    fs.writeSync(2, `unknown mode "${mode}"\n`);
    process.exit(1);
  }
}

// Run only when spawned as the entry script; the parent test imports this
// module for the shared constants and must NOT execute main().
const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isMain) {
  main().catch((e) => {
    fs.writeSync(2, `checkpoint-ownership-child failed: ${(e as Error).stack ?? e}\n`);
    process.exit(1);
  });
}
