import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { it } from "node:test";
import { measure } from "../bench/efficiency.mts";
import { redactData } from "../src/security.js";
import { readCheckpoint, saveCheckpoint } from "../src/swarm/checkpoint-journal.js";
import { SwarmCoordinator } from "../src/swarm/coordinator.js";
import { MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import type { SwarmRecord } from "../src/types.js";

const name = () => path.join(process.env.BUILDING_BLOCKS_CHECKPOINT_DIR!, crypto.randomUUID() + ".json");
const parse = (base: string) => JSON.parse(fs.readFileSync(base, "utf8"));
const journal = (base: string) => base + ".journal-" + parse(base).generation;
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
  return { base, sw, file: journal(base) };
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
      if (parse(base).generation) frames++;
      if (sw.final) assert.equal(parse(base).schema_version, 2);
    };
  });
  assert.ok(saves >= 200 && frames > 180);
  assert.ok(result.checkpoint.writes >= saves);
  assert.ok(result.checkpoint.bytes < 6_440_000);
});

it("ignores only a torn tail, preserves receipts and evidence, and refuses damaged or missing files", () => {
  const { sw, base, file } = fixture();
  const initial = load(base);
  const message = { body: "hello", consumed_at: "", consumed_by: "" };
  Object.assign(sw.blackboard.messages, [message]);
  saveCheckpoint(base, sw);
  const first = fs.statSync(file).size;
  message.consumed_at = "2026-01-01";
  message.consumed_by = "lead";
  Object.assign(sw.gate_evidence!, { test: { passed: true } });
  saveCheckpoint(base, sw);
  const prior = load(base);
  assert.deepEqual(prior.blackboard.messages, [message]);
  assert.deepEqual(prior.gate_evidence, sw.gate_evidence);
  const last = fs.statSync(file).size;
  sw.blackboard.kv.note = "multi-byte " + String.fromCodePoint(0x1f680) + " token: " + secret;
  delete sw.blackboard.kv.secret;
  saveCheckpoint(base, sw);
  const bytes = fs.readFileSync(file);
  assert.ok(!bytes.includes(secret) && !fs.readFileSync(base).includes(secret));
  assert.deepEqual(load(base), JSON.parse(JSON.stringify(redactData(sw))));
  for (let i = last; i < bytes.length; i++) {
    fs.writeFileSync(file, bytes.subarray(0, i));
    assert.deepEqual(load(base), prior);
  }
  for (const i of [65, 73, first - 1]) {
    fs.writeFileSync(file, bytes.subarray(0, i));
    assert.deepEqual(load(base), initial);
  }
  bytes[first + 75] ^= 1;
  fs.writeFileSync(file, bytes);
  assert.throws(() => load(base), /checksum/);
  fs.copyFileSync(fixture().file, file);
  assert.throws(() => load(base), /does not match/);
  const copy = name();
  fs.copyFileSync(base, copy);
  assert.throws(() => load(copy), /required checkpoint journal/);
  fs.unlinkSync(base);
  assert.throws(() => saveCheckpoint(base, sw), /ENOENT/);
});

it("checks sequence and rejects prototype paths even with valid checksums", () => {
  const { base, file } = fixture();
  const header = fs.readFileSync(file, "utf8");
  for (const [seq, key] of [[2, "events"], [1, "__proto__"], [1, "constructor"], [1, "prototype"]]) {
    const body = JSON.stringify([seq, [[[key, "polluted"], true]]]);
    const digest = crypto.createHash("sha256").update(header.trim() + body).digest("hex");
    fs.writeFileSync(file, header + digest + body + "\n");
    assert.throws(() => load(base), /sequence|patch/);
  }
  assert.ok(!Object.hasOwn(Object.prototype, "polluted"));
});

for (const mode of ["append", "compact", "pause"]) {
  it("recovers exactly old or new after each filesystem step during " + mode, () => {
    for (let stop = 1; stop < 30; stop++) {
      const { base, sw, file } = fixture();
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
        if (mode === "compact") assert.notEqual(journal(base), file);
        if (mode !== "append") assert.ok(!fs.existsSync(file));
        if (mode === "pause") assert.equal(parse(base).schema_version, 2);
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
  const file = journal(base);
  const original = sw.limits.max_teams;
  sw.limits.max_teams = 1e9;
  save();
  const bad = fs.readFileSync(file);
  await assert.rejects(make().resumeSwarm(base), /max_teams/);
  assert.deepEqual(fs.readFileSync(file), bad);
  sw.limits.max_teams = original;
  save();
  await make().resumeSwarm(base);
  assert.throws(save, /single owner/);
  assert.ok(!fs.existsSync(file));
});

it("publishes a fresh base on retry after a partial append fails", () => {
  const { base, sw, file } = fixture();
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
  assert.notEqual(journal(base), file);
  assert.equal(load(base).blackboard.kv.test, "retried");
});
