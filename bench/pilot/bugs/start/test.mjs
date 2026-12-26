import assert from "node:assert/strict";
const checks = {
  lru: ({ LRU }) => { const c = new LRU(2).set("a", 1).set("b", 2).set("a", 3).set("c", 4); assert.deepEqual(c.keys(), ["a", "c"]); },
  emitter: ({ Emitter }) => { const e = new Emitter(); let n = 0; const off = e.on("x", () => n++); e.on("x", () => n++); off(); off(); e.emit("x"); assert.equal(n, 1); },
  dates: ({ addMonths }) => assert.equal(addMonths("2026-01-31", 1), "2026-02-28"),
  equal: ({ equal }) => { assert.equal(equal([1, { a: 2 }], [1, { a: 2 }]), true); assert.equal(equal({ a: undefined }, { b: undefined }), false); },
  limit: async ({ mapLimit }) => assert.deepEqual(await mapLimit([20, 1], 2, async (ms) => { await new Promise((r) => setTimeout(r, ms)); return ms; }), [20, 1]),
  money: ({ split, format }) => { assert.deepEqual(split(100, [1, 1, 1]), [34, 33, 33]); assert.equal(format(5), "$0.05"); },
};
for (const [name, run] of Object.entries(checks)) {
  try { await run(await import(`./${name}.mjs`)); console.log(name + " ok"); } catch (e) { console.log(name + " FAILED: " + e.message); process.exitCode = 1; }
}
