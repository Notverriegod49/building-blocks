import assert from "node:assert/strict";
import { parseDuration } from "./duration.mjs";
import { parseCsv } from "./csv.mjs";
import { parseRange } from "./range.mjs";
import { matches } from "./glob.mjs";
import { render } from "./template.mjs";
import { parseIni } from "./ini.mjs";
const checks = {
  duration: () => assert.equal(parseDuration("1h30m"), 5400000),
  csv: () => assert.deepEqual(parseCsv('a,"b,c"\n1,2\n'), [["a", "b,c"], ["1", "2"]]),
  range: () => assert.deepEqual(parseRange("bytes=0-499", 1000), [{ start: 0, end: 499 }]),
  glob: () => { assert.equal(matches("src/*.js", "src/a.js"), true); assert.equal(matches("src/*.js", "src/a/b.js"), false); },
  template: () => assert.equal(render("Hi {{name}}!", { name: "Ann" }), "Hi Ann!"),
  ini: () => assert.deepEqual(parseIni("[a]\nb = c"), { a: { b: "c" } }),
};
for (const [name, run] of Object.entries(checks)) {
  try { run(); console.log(name + " ok"); } catch (e) { console.log(name + " FAILED: " + e.message); process.exitCode = 1; }
}
