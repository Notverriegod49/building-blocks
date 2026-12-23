import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { it } from "node:test";
import { replayCheckpoint } from "../src/swarm/checkpoint-replay.js";
import { measure } from "../bench/efficiency.mts";
import { checkpointSnapshot, redactData, trackSecretEnvVar } from "../src/security.js";
import { readCheckpoint, saveCheckpoint } from "../src/swarm/checkpoint-journal.js";
import { SwarmCoordinator } from "../src/swarm/coordinator.js";
import { MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import type { SwarmRecord } from "../src/types.js";

const name = () => path.join(process.env.BUILDING_BLOCKS_CHECKPOINT_DIR!, crypto.randomUUID() + ".json");
const parse = (base: string) => JSON.parse(fs.readFileSync(base, "utf8"));
const view = (base: string) => replayCheckpoint(fs.readFileSync(base, "utf8"));
function load(base: string) {
  return readCheckpoint(base) as SwarmRecord;
}
const secret = "fake".repeat(7);
function fixture() {
  const base = name();
  const sw = {
    schema_version: 2, blackboard: { kv: { padding: "a".repeat(35000), secret }, messages: [] },
    events: [], gate_evidence: {}, tasks: {},
  } as unknown as SwarmRecord;
  saveCheckpoint(base, sw);
  return { base, sw };
}

it("replays every transition of the full mock benchmark within the write ceiling", async () => {
  let saves = 0, frames = 0;
  const result = await measure(46, coordinator => {
    const owner = coordinator as unknown as { checkpoint(sw: SwarmRecord): void };
    const original = owner.checkpoint.bind(owner);
    owner.checkpoint = sw => {
      original(sw);
      const base = sw.checkpoint_path!;
      assert.deepEqual(load(base), JSON.parse(JSON.stringify(redactData(sw))));
      saves++;
      if (fs.readFileSync(base, "utf8").trimEnd().includes("\n")) frames++;
      if (sw.final) assert.equal(parse(base).schema_version, 2);
    };
  });
  assert.ok(saves >= 200 && frames > 180);
  assert.ok(result.checkpoint.writes >= saves);
  assert.ok(result.checkpoint.bytes < 6_440_000);
});

it("ignores only a torn tail, preserves receipts and evidence, and refuses damaged or missing files", () => {
  const { sw, base } = fixture();
  const initial = load(base);
  const start = fs.statSync(base).size;
  const message = { body: "hello", consumed_at: "", consumed_by: "" };
  Object.assign(sw.blackboard.messages, [message]);
  saveCheckpoint(base, sw);
  const first = fs.statSync(base).size;
  message.consumed_at = "2026-01-01";
  message.consumed_by = "lead";
  Object.assign(sw.gate_evidence!, { test: { passed: true } });
  saveCheckpoint(base, sw);
  const prior = load(base);
  assert.deepEqual(prior.blackboard.messages, [message]);
  assert.deepEqual(prior.gate_evidence, sw.gate_evidence);
  const last = fs.statSync(base).size;
  sw.blackboard.kv.note = "multi-byte " + String.fromCodePoint(0x1f680) + " token: " + secret;
  delete sw.blackboard.kv.secret;
  saveCheckpoint(base, sw);
  const bytes = fs.readFileSync(base);
  assert.ok(!bytes.includes(secret));
  assert.deepEqual(view(base), load(base));
  assert.deepEqual(load(base), JSON.parse(JSON.stringify(redactData(sw))));
  for (let i = last; i < bytes.length; i++) {
    fs.writeFileSync(base, bytes.subarray(0, i));
    assert.deepEqual(load(base), prior);
    assert.deepEqual(view(base), prior);
  }
  for (const i of [start, start + 8, first - 1]) {
    fs.writeFileSync(base, bytes.subarray(0, i));
    assert.deepEqual(load(base), initial);
  }
  bytes[first + 75] ^= 1;
  fs.writeFileSync(base, bytes);
  assert.throws(() => load(base), /checksum/);
  bytes[first + 75] ^= 1;
  const lines = bytes.toString().split("\n");
  for (const damaged of [[lines[0], lines[2], lines[3]], [lines[0], lines[2], lines[1]]]) {
    fs.writeFileSync(base, damaged.join("\n") + "\n");
    assert.throws(() => load(base), /checksum/);
    assert.throws(() => view(base), /sequence/);
  }
  fs.writeFileSync(base, bytes.toString().replace("aaaa", "bbbb"));
  assert.throws(() => load(base), /checksum/);
  const current = JSON.parse(JSON.stringify(redactData(sw)));
  saveCheckpoint(base, sw);
  assert.deepEqual(parse(base), current, "an edited file is replaced, never appended to");
  saveCheckpoint(base, sw);
  fs.unlinkSync(base);
  saveCheckpoint(base, sw);
  assert.deepEqual(parse(base), current, "a deleted file is written again");
});

it("checks sequence and rejects prototype paths even with valid checksums", () => {
  const { base } = fixture();
  const header = fs.readFileSync(base, "utf8");
  const seed = crypto.createHash("sha256").update(header.trim()).digest("hex");
  for (const [seq, key] of [[2, "events"], [1, "__proto__"], [1, "constructor"], [1, "prototype"]]) {
    const body = JSON.stringify([seq, [[[key, "polluted"], true]]]);
    const digest = crypto.createHash("sha256").update(seed + body).digest("hex");
    fs.writeFileSync(base, header + digest + body + "\n");
    assert.throws(() => load(base), /sequence|patch/);
    assert.throws(() => view(base), /sequence|patch/);
  }
  assert.ok(!Object.hasOwn(Object.prototype, "polluted"));
});

for (const mode of ["append", "compact", "pause"]) {
  it("recovers exactly old or new after each filesystem step during " + mode, () => {
    for (let stop = 1; stop < 30; stop++) {
      const { base, sw } = fixture();
      sw.blackboard.kv.before = true;
      saveCheckpoint(base, sw);
      const before = load(base);
      sw.blackboard.kv.after = mode === "compact" ? "z".repeat(150000) : true;
      if (mode === "pause") sw.blackboard.kv.autonomy = { version: 1, status: "awaiting_human" };
      const after = JSON.parse(JSON.stringify(redactData(sw)));
      const methods = ["openSync", "writeFileSync", "fsyncSync", "closeSync", "renameSync", "unlinkSync"] as const;
      const original = { ...fs };
      let steps = 0;
      const crash = new Error("simulated crash");
      try {
        for (const key of methods) {
          (fs as any)[key] = (...args: unknown[]) => {
            const result = (original[key] as Function)(...args);
            if (++steps === stop) {
              if (key === "openSync") original.closeSync(result);
              throw crash;
            }
            return result;
          };
        }
        saveCheckpoint(base, sw);
      } catch (e) { assert.equal(e, crash); }
      finally { for (const key of methods) (fs as any)[key] = original[key]; }
      const actual = load(base);
      assert.deepEqual(actual, actual.blackboard.kv.after ? after : before);
      if (steps < stop) {
        assert.deepEqual(actual, after);
        if (mode !== "append") assert.equal(parse(base).schema_version, 2);
        return;
      }
    }
    assert.fail("did not reach end of write");
  });
}

it("validates after replay, restores a rejected takeover and fences the superseded writer", async () => {
  const base = name();
  const make = () => {
    const { registry } = createDefaultAdapterRegistry();
    registry.register(new MockAdapter());
    return new SwarmCoordinator({ adapters: registry });
  };
  const owner = make();
  const init = await owner.initSwarm({ request: "test", checkpoint_path: base, skip_validation_pings: true,
    specialist_model: { provider: "mock", model: "test" } });
  const sw = owner.getSwarm(init.swarm_id);
  const save = () => (owner as any).checkpoint(sw);
  sw.blackboard.kv.padding = "a".repeat(40000);
  save();
  const original = sw.limits.max_teams;
  sw.limits.max_teams = 1e9;
  save();
  const bad = fs.readFileSync(base);
  await assert.rejects(make().resumeSwarm(base), /max_teams/);
  assert.deepEqual(fs.readFileSync(base), bad);
  sw.limits.max_teams = original;
  save();
  const copy = name();
  fs.copyFileSync(base, copy);
  assert.throws(() => parse(copy), SyntaxError);
  const resumed = make();
  await resumed.resumeSwarm(copy);
  assert.equal(resumed.getSwarm(init.swarm_id).limits.max_teams, original);
  assert.equal(parse(copy).checkpoint_path, copy);
  await make().resumeSwarm(base);
  assert.throws(save, /single owner/);
  assert.equal(parse(base).schema_version, 2);
});

it("publishes a fresh base on retry after a partial append fails", () => {
  const { base, sw } = fixture();
  const before = load(base);
  const write = fs.writeFileSync;
  sw.blackboard.kv.test = "incomplete";
  try {
    fs.writeFileSync = (fd, data) => {
      write(fd, String(data).slice(0, 80));
      throw new Error("disk full");
    };
    assert.throws(() => saveCheckpoint(base, sw), /disk full/);
  } finally {
    fs.writeFileSync = write;
  }
  assert.deepEqual(load(base), before);
  sw.blackboard.kv.test = "retried";
  saveCheckpoint(base, sw);
  assert.equal(parse(base).schema_version, 2);
  assert.equal(load(base).blackboard.kv.test, "retried");
});

it("bounds even unterminated records and reads legacy JSON", () => {
  const { base, sw } = fixture();
  fs.appendFileSync(base, "x".repeat(150000));
  assert.throws(() => load(base), /Oversized/);
  assert.throws(() => view(base), /Oversized/);
  for (const indent of [0, 2]) {
    fs.writeFileSync(base, JSON.stringify(redactData(sw), null, indent));
    assert.deepEqual(view(base), load(base));
  }
});

it("waits for a program that briefly holds the file open, and gives up cleanly", () => {
  const { base, sw } = fixture();
  const rename = fs.renameSync;
  const busy = Object.assign(new Error("in use"), { code: "EPERM" });
  let failures = 2;
  try {
    fs.renameSync = (from, to) => { if (failures-- > 0) throw busy; rename(from, to); };
    sw.blackboard.kv.autonomy = { status: "awaiting_human" };
    saveCheckpoint(base, sw);
    assert.equal(load(base).blackboard.kv.autonomy !== undefined, true);
    const saved = fs.readFileSync(base);
    failures = Infinity;
    sw.blackboard.kv.note = "lost";
    assert.throws(() => saveCheckpoint(base, sw), /in use/);
    assert.deepEqual(fs.readFileSync(base), saved);
  } finally {
    fs.renameSync = rename;
  }
  const prefix = path.basename(base);
  assert.deepEqual(fs.readdirSync(path.dirname(base)).filter(f => f.startsWith(prefix)), [prefix]);
});

const windows = process.platform === "win32" && "Windows can't replace a file that is held open";
it("leaves one file and never appends to a reader's old handle after compaction", { skip: windows }, () => {
  const { base, sw } = fixture();
  const old = fs.openSync(base, "r");
  const prior = fs.readFileSync(base);
  try {
    sw.blackboard.kv.large = "x".repeat(150000);
    saveCheckpoint(base, sw);
    sw.blackboard.kv.note = "new";
    saveCheckpoint(base, sw);
    assert.deepEqual(fs.readFileSync(old), prior);
    assert.equal(load(base).blackboard.kv.note, "new");
    sw.blackboard.kv.autonomy = { status: "awaiting_human" };
    saveCheckpoint(base, sw);
    const prefix = path.basename(base);
    assert.deepEqual(fs.readdirSync(path.dirname(base)).filter(f => f.startsWith(prefix)), [prefix]);
  } finally {
    fs.closeSync(old);
  }
});

it("a snapshot that reuses an earlier one equals a full one, and rescans when a secret appears", () => {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const keys = ["a", "b", "token", "api_key", "note", "sk-" + secret, "constructor"];
  const values = [() => 1, () => null, () => undefined, () => "plain " + random(9), () => "sk-" + secret, () => [], () => ({}), () => true];
  const renamed = (v: any): boolean => Boolean(v) && typeof v === "object" && Object.entries(v).some(([key, item]) => key.startsWith("sk-") || renamed(item));
  const state: any = { list: [], map: {} };
  let previous = checkpointSnapshot(state) as object;
  for (let step = 0; step < 3_000; step++) {
    let at: any = state;
    for (let depth = random(5); depth > 0; depth--) {
      const inside = Object.values(at).filter(v => v && typeof v === "object");
      if (!inside.length) break;
      at = inside[random(inside.length)];
    }
    if (Array.isArray(at)) random(4) && at.length < 6 ? at.push(values[random(8)]()) : at.splice(random(at.length + 1), 1);
    else if (random(4)) at[keys[random(7)]] = values[random(8)]();
    else if (at !== state) delete at[keys[random(7)]];
    const before = JSON.stringify(previous), next = checkpointSnapshot(state, previous) as object;
    assert.deepEqual(next, checkpointSnapshot(state), "step " + step);
    assert.equal(JSON.stringify(previous), before, "An earlier snapshot never changes.");
    // Objects with a redacted key are built again each time.
    if (!renamed(state)) assert.equal(checkpointSnapshot(state, next), next, "Without changes it is the same object.");
    previous = next;
  }

  const env = "BB_TEST_LATE_SECRET", text = { note: "value plum-orchard-91" };
  const early = checkpointSnapshot(text) as object;
  trackSecretEnvVar(env);
  process.env[env] = "plum-orchard-91";
  try { assert.doesNotMatch(JSON.stringify(checkpointSnapshot(text, early)), /plum/); }
  finally { delete process.env[env]; }
});

it("a secret set between saves leaves no trace in the file", () => {
  const { base, sw } = fixture();
  const kv = sw.blackboard.kv as Record<string, unknown>, value = "quiet-harbor-73", env = "BB_TEST_NEW_SECRET";
  kv[value] = { note: "Use " + value };
  saveCheckpoint(base, sw);
  assert.match(fs.readFileSync(base, "utf8"), /quiet-harbor/);
  trackSecretEnvVar(env);
  process.env[env] = value;
  try {
    saveCheckpoint(base, sw);
    assert.doesNotMatch(fs.readFileSync(base, "utf8"), /quiet-harbor/);
    kv.after = 1;
    saveCheckpoint(base, sw);
    assert.equal((load(base).blackboard.kv as Record<string, unknown>).after, 1);
    assert.ok(fs.readFileSync(base, "utf8").trimEnd().includes("\n"), "Later saves are small again.");
  } finally { delete process.env[env]; }
});
