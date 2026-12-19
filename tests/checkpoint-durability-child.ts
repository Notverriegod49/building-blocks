/**
 * Checkpoint-durability child fixture (NOT a test file): runs a real
 * SwarmCoordinator with an offline MockAdapter and freezes THIS process inside
 * a checkpoint write at a deterministic barrier, so the parent test can
 * hard-kill it in an exact on-disk crash window:
 *
 *   mode "partial"    — frozen inside writeFileSync of the temp file, after
 *                       writing only half the serialization (pre-fsync,
 *                       pre-rename). The committed checkpoint is the prior one.
 *   mode "pre-rename" — frozen inside renameSync BEFORE the real rename, after
 *                       the temp file was fully written, fsynced and closed.
 *                       The wrapper also refuses (exit 3/4) if the coordinator
 *                       ever renames before fsync or at the wrong target.
 *   mode "racer"      — waits for GO_FILE, then attempts resumeSwarm; prints
 *                       RESUMED (and hangs, holding the lock) or LOCKED (exits).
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

export const DURABLE_A_ID = "task_durable_a";
export const DURABLE_B_ID = "task_durable_b";
export const DURABLE_USAGE = { input_tokens: 1600, output_tokens: 400 };

const sha = (b: Buffer): string => crypto.createHash("sha256").update(b).digest("hex");
const out = (line: string): void => {
  fs.writeSync(1, `${line}\n`);
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Freeze the process synchronously until the parent kills it. */
function freezeForever(): never {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  for (;;) Atomics.wait(buf, 0, 0, 2147483647);
}

function envelope() {
  return {
    status: "complete",
    deliverable: { marker: "ARTIFACT:durable" },
    assumptions: [],
    needs: [],
    self_check: { passed: true, notes: "ok" },
  };
}

function newCoordinator(): SwarmCoordinator {
  const mock = new MockAdapter("mock", async () => {
    const env = envelope();
    return { text: JSON.stringify(env), json: env, usage: DURABLE_USAGE };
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

function teamSpec(): PlannedTeam {
  return {
    team_id: "alpha",
    lead_title: "alpha lead",
    mandate: "alpha mandate",
    specialists: [{ role_id: "worker", count: 1 }],
    consumes: [],
    produces: [],
    optional: false,
  };
}

function makePlan(swarm_id: string): SwarmPlan {
  return {
    swarm_id,
    domain: "test",
    complexity: "S",
    deliverables: [],
    teams: [teamSpec()],
    contracts: [],
    integration_order: ["alpha"],
    gates: [],
    style_guide: {},
  };
}

async function writeMode(checkpointName: string, cpPath: string, mode: "partial" | "pre-rename"): Promise<void> {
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
  let barrierTmp = "";
  let writtenBytes = 0;
  let fullBytes = 0;
  const ev = (tmp: string, op: string): void => {
    const list = eventsByTmp.get(tmp);
    if (list) list.push(op);
  };

  function barrier(tmp: string, kind: "partial" | "pre-rename"): never {
    const payload: Record<string, unknown> = {
      mode: kind,
      pid: process.pid,
      tmp: path.basename(tmp),
      events: eventsByTmp.get(tmp) ?? [],
      target_sha: sha(fs.readFileSync(cpPath)),
      prior_sha: priorSha,
    };
    if (kind === "pre-rename") payload.temp_sha = sha(fs.readFileSync(tmp));
    if (kind === "partial") {
      payload.written_bytes = writtenBytes;
      payload.full_bytes = fullBytes;
    }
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
    if (tmp && armed && mode === "partial" && text.includes(`"${DURABLE_B_ID}"`)) {
      const half = text.slice(0, Math.floor(text.length / 2));
      writtenBytes = Buffer.byteLength(half, "utf-8");
      fullBytes = Buffer.byteLength(text, "utf-8");
      realWriteFile(file as number, half, options as fs.WriteFileOptions);
      ev(tmp, "write-partial");
      barrier(tmp, "partial");
    }
    const r = realWriteFile(file as fs.PathOrFileDescriptor, data as string | NodeJS.ArrayBufferView, options as fs.WriteFileOptions);
    if (tmp) {
      ev(tmp, "write");
      if (armed && text.includes(`"${DURABLE_B_ID}"`)) barrierTmp = tmp;
    }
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
      if (armed && mode === "pre-rename" && src === barrierTmp) barrier(src, "pre-rename");
      ev(src, "rename");
    }
    return realRename(oldPath as fs.PathLike, newPath as fs.PathLike);
  }) as typeof fs.renameSync;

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
    task: spec("durable accepted work"), task_id: DURABLE_A_ID,
  });
  if (a.status !== "awaiting_review") throw new Error(`task A did not settle: ${a.status}`);
  await c.reviewTask({ swarm_id: init.swarm_id, task_id: DURABLE_A_ID, verdict: "accept" });

  // The committed checkpoint now holds exactly the accepted-A state. Signal
  // the parent an independent hash of it, then arm the barrier: the NEXT
  // checkpoint write that contains task B freezes mid-write.
  priorSha = sha(fs.readFileSync(cpPath));
  out(`PRIOR ${priorSha}`);
  armed = true;

  // Never returns: its checkpoint write freezes at the barrier until killed.
  await c.dispatchTask({
    swarm_id: init.swarm_id, team_id: "alpha", specialist_role: "worker",
    task: spec("never-committed work"), task_id: DURABLE_B_ID, execute: false,
  });
  throw new Error("barrier write completed unexpectedly");
}

async function racerMode(cpPath: string): Promise<void> {
  const goFile = process.env.GO_FILE;
  if (!goFile) {
    fs.writeSync(2, "racer mode requires GO_FILE\n");
    process.exit(1);
  }
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(goFile)) {
    if (Date.now() >= deadline) {
      out(`TIMEOUT ${process.pid}`);
      process.exit(2);
    }
    await sleep(2);
  }
  const c = newCoordinator();
  try {
    const sw = await c.resumeSwarm(cpPath);
    out(`RESUMED ${process.pid} ${sw.swarm_id}`);
    // Ref'd handle keeps the loop alive so the winner deterministically holds
    // the lock until the parent kills it (a pending promise alone would exit).
    setInterval(() => {}, 1 << 30);
    await new Promise<never>(() => {});
  } catch (e) {
    out(`LOCKED ${process.pid} ${(e as Error).message.split("\n")[0]}`);
    process.exit(0);
  }
}

async function main(): Promise<void> {
  const checkpointName = process.argv[2];
  const mode = process.argv[3];
  const baseDir = process.env.BUILDING_BLOCKS_CHECKPOINT_DIR;
  if (!checkpointName || !mode || !baseDir) {
    fs.writeSync(2, "checkpoint-durability-child requires argv[2]=name, argv[3]=mode, BUILDING_BLOCKS_CHECKPOINT_DIR\n");
    process.exit(1);
  }
  const cpPath = path.join(baseDir, checkpointName);
  if (mode === "partial" || mode === "pre-rename") {
    await writeMode(checkpointName, cpPath, mode);
  } else if (mode === "racer") {
    await racerMode(cpPath);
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
    fs.writeSync(2, `checkpoint-durability-child failed: ${(e as Error).stack ?? e}\n`);
    process.exit(1);
  });
}
