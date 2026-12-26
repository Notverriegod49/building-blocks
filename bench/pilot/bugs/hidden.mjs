import { check, eq, throws } from "./_check.mjs";
const on = (module, name, fn) => check(module, name, async () => fn(await import(`./${module}.mjs`)));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

on("lru", "stored undefined counts as use", ({ LRU }) => { const c = new LRU(2).set("a", undefined).set("b", 1); c.get("a"); c.set("c", 1); eq(c.keys(), ["a", "c"]); });
on("lru", "updating a full cache removes nothing", ({ LRU }) => { const c = new LRU(2).set("a", 1).set("b", 2).set("b", 3); eq([c.keys(), c.get("b"), c.size], [["a", "b"], 3, 2]); });
on("lru", "updating counts as use", ({ LRU }) => { const c = new LRU(3).set("a", 1).set("b", 2).set("a", 3).set("c", 4); eq(c.keys(), ["b", "a", "c"]); });
on("lru", "has and peek are not use", ({ LRU }) => { const c = new LRU(2).set("a", 1).set("b", 2); c.has("a"); c.peek("a"); c.set("c", 3); eq(c.keys(), ["b", "c"]); });
for (const n of [0, -1, 1.5, NaN, "2", undefined]) on("lru", `capacity ${n}`, ({ LRU }) => throws(() => new LRU(n), "RangeError"));

on("emitter", "once that emits again", ({ Emitter }) => { const e = new Emitter(); let n = 0; e.once("x", () => { if (++n < 5) e.emit("x"); }); e.emit("x"); eq([n, e.emit("x")], [1, 0]); });
on("emitter", "removed before its turn", ({ Emitter }) => { const e = new Emitter(), seen = []; let off; e.on("x", () => { seen.push(1); off(); }); off = e.on("x", () => seen.push(2)); eq([e.emit("x"), seen], [1, [1]]); });
on("emitter", "added while running", ({ Emitter }) => { const e = new Emitter(); let n = 0; e.on("x", () => { e.on("x", () => n++); }); eq([e.emit("x"), n], [1, 0]); });
on("emitter", "first error, others run", ({ Emitter }) => { const e = new Emitter(); let n = 0, got; e.on("x", () => { throw new Error("one"); }); e.on("x", () => n++); e.on("x", () => { throw new Error("two"); }); try { e.emit("x"); } catch (error) { got = error.message; } eq([got, n], ["one", 1]); });
on("emitter", "same function twice", ({ Emitter }) => { const e = new Emitter(); let n = 0; const fn = () => n++; e.on("x", fn); const off = e.on("x", fn); eq(e.emit("x"), 2); off(); off(); eq(e.emit("x"), 1); });

for (const [args, want] of [[["2024-01-31", 1], "2024-02-29"], [["2026-03-31", -1], "2026-02-28"], [["2026-12-15", 1], "2027-01-15"], [["2026-08-31", -14], "2025-06-30"]]) on("dates", `addMonths ${args}`, (m) => eq(m.addMonths(...args), want));
for (const [args, want] of [[["2026-01-02", "2026-01-02"], 1], [["2026-01-02", "2026-01-05"], 2], [["2026-01-03", "2026-01-04"], 0], [["2026-01-05", "2026-01-02"], 0]]) on("dates", `workdays ${args}`, (m) => eq(m.workdays(...args), want));
for (const [day, want] of [["2026-01-01", "2026-W01"], ["2025-12-29", "2026-W01"], ["2027-01-01", "2026-W53"], ["2026-01-04", "2026-W01"], ["2026-01-05", "2026-W02"]]) on("dates", `isoWeek ${day}`, (m) => eq(m.isoWeek(day), want));

const loop = () => { const o = { a: 1 }; o.self = o; return o; };
class P { constructor() { this.a = 1; } }
for (const [name, a, b, want] of [
  ["NaN", [NaN], [NaN], true], ["0 and -0", 0, -0, true], ["array and object", [], {}, false], ["prototypes", new P(), { a: 1 }, false],
  ["undefined key", { a: undefined }, {}, false], ["different undefined keys", { a: undefined, b: 1 }, { b: 1, c: undefined }, false], ["dates", new Date(1), new Date(2), false], ["invalid dates", new Date(NaN), new Date(NaN), true],
  ["map order", new Map([[1, { a: 1 }], [2, 0]]), new Map([[2, 0], [1, { a: 1 }]]), true], ["map with an undefined value", new Map([[1, undefined]]), new Map([[2, undefined]]), false],
  ["sets", new Set([1, 2]), new Set([2, 1]), true], ["cycles", loop(), loop(), true], ["array lengths", [1, , ], [1], false], ["null", null, {}, false],
]) on("equal", name, (m) => eq(m.equal(a, b), want));

on("limit", "limit and start order", async ({ mapLimit }) => { let running = 0, most = 0; const started = []; const out = await mapLimit(new Set([1, 2, 3, 4, 5]), 2, async (n, i) => { started.push(i); most = Math.max(most, ++running); await wait(6 - n); running--; return n * 2; }); eq([out, most, started], [[2, 4, 6, 8, 10], 2, [0, 1, 2, 3, 4]]); });
on("limit", "first error after the rest settle", async ({ mapLimit }) => {
  const started = []; let settled = false, got;
  try { await mapLimit([1, 2, 3, 4], 2, async (n) => { started.push(n); if (n === 1) throw new Error("one"); await wait(20); settled = true; throw new Error("two"); }); } catch (e) { got = e.message; }
  eq([got, settled, started], ["one", true, [1, 2]]);
});
on("limit", "plain values and throws", async ({ mapLimit }) => { eq(await mapLimit([1], 9, (n) => n), [1]); eq(await mapLimit([], 2, () => 1), []); await throws(() => mapLimit([1], 1, () => { throw new TypeError("x"); }), "TypeError"); });
on("limit", "retries rejections with growing waits", async ({ retry }) => { const waits = []; eq(await retry(async (n) => { if (n < 4) throw new Error("no"); return n; }, { attempts: 4, delay: 10, sleep: async (ms) => { waits.push(ms); } }), 4); eq(waits, [10, 20, 40]); });
on("limit", "last error, no wait after it", async ({ retry }) => { const waits = []; let got; try { await retry(async (n) => { throw new Error("no " + n); }, { attempts: 2, delay: 5, sleep: async (ms) => { waits.push(ms); } }); } catch (e) { got = e.message; } eq([got, waits], ["no 2", [5]]); });
on("limit", "stops when not retryable", async ({ retry }) => { let n = 0; await throws(() => retry(async () => { n++; throw new Error("no"); }, { retryable: () => false, sleep: async () => {} })); eq(n, 1); });

for (const [args, want] of [[[100, [1, 2, 3]], [17, 33, 50]], [[5, [1, 1]], [3, 2]], [[1, [0, 1, 1]], [0, 1, 0]], [[-100, [1, 1, 1]], [-34, -33, -33]], [[-1, [1, 1]], [-1, 0]], [[0, [1, 2]], [0, 0]], [[10, [3, 3, 1]], [4, 4, 2]]]) on("money", `split ${JSON.stringify(args)}`, (m) => eq(m.split(...args), want));
for (const weights of [[], [0, 0], [1, -1], [2, -1]]) on("money", `rejects weights ${JSON.stringify(weights)}`, (m) => throws(() => m.split(10, weights), "RangeError"));
for (const [cents, want] of [[123450, "$1,234.50"], [-5, "-$0.05"], [0, "$0.00"], [123456789012, "$1,234,567,890.12"], [99900, "$999.00"]]) on("money", `format ${cents}`, (m) => eq(m.format(cents), want));
