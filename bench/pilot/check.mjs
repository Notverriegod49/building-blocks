/** Runs hidden cases one by one and prints one JSON line, so a crash in one module can't hide the others. */
import { deepStrictEqual } from "node:assert";
export const eq = deepStrictEqual;
const cases = [];
export const check = (module, name, fn) => { cases.push({ module, name, fn }); };
export async function throws(fn, type) {
  try { await fn(); } catch (e) {
    if (type && e?.name !== type) throw new Error(`threw ${e?.name}, expected ${type}`);
    return;
  }
  throw new Error("did not throw");
}
export async function report(token) {
  const failed = [], modules = {};
  for (const { module, name, fn } of cases) {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("took over 2 seconds")), 2000); });
    modules[module] ??= { passed: 0, total: 0 };
    modules[module].total++;
    try { await Promise.race([(async () => fn())(), late]); modules[module].passed++; }
    catch (e) { failed.push(`${module}: ${name}: ${String(e?.message ?? e).split("\n")[0].slice(0, 120)}`); }
    finally { clearTimeout(timer); }
  }
  console.log("\n" + token + JSON.stringify({ passed: cases.length - failed.length, total: cases.length, modules, failed }));
  process.exit(0);
}
