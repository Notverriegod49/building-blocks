import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { showChanges } from "../src/tools/diff.js";

const lines = (n: number, change: Record<number, string> = {}) => Array.from({ length: n }, (_, i) => change[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";

describe("diffs for reviewers", () => {
  it("shows changed lines with their surroundings and line numbers", () => {
    assert.equal(showChanges([{ path: "a.js", before: lines(30), after: lines(30, { 10: "ten", 25: "x\ny" }) }]), [
      "--- a.js", "+++ a.js",
      "@@ -7 +7 @@", " line 7", " line 8", " line 9", "-line 10", "+ten", " line 11", " line 12", " line 13",
      "@@ -22 +22 @@", " line 22", " line 23", " line 24", "-line 25", "+x", "+y", " line 26", " line 27", " line 28",
    ].join("\n"));
  });

  it("marks new, emptied and deleted files, and ignores changes nobody can see", () => {
    assert.equal(showChanges([{ path: "n.js", before: null, after: "a\n" }]), "--- (new file)\n+++ n.js\n@@ -1 +1 @@\n+a");
    assert.equal(showChanges([{ path: "e.js", before: "a\n", after: "" }]), "--- e.js\n+++ e.js\n@@ -1 +1 @@\n-a");
    assert.equal(showChanges([{ path: "d.js", before: "a\n", after: null }]), "--- d.js\n+++ (deleted)\n@@ -1 +1 @@\n-a");
    assert.equal(showChanges([{ path: "s.js", before: "a\r\nb\r\n", after: "a\nb\n" }]), "");
  });

  it("rebuilds the new file from its lines, whatever changed", () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    for (let round = 0; round < 200; round++) {
      const text = () => Array.from({ length: 1 + random(12) }, () => "abc"[random(3)]).join("\n") + "\n";
      const before = text(), after = text();
      const shown = showChanges([{ path: "f", before, after }], 1e6).split("\n").slice(2);
      if (before === after) continue;
      const side = (skip: string) => shown.filter((l) => !l.startsWith("@@") && l[0] !== skip).map((l) => l.slice(1));
      const has = (whole: string, part: string[]) => {
        const rest = whole.trimEnd().split("\n");
        for (const line of part) { const at = rest.indexOf(line); assert.ok(at >= 0, `${before}->${after}`); rest.splice(0, at + 1); }
      };
      has(before, side("+"));
      has(after, side("-"));
    }
  });

  it("hides secrets and cuts the largest files first", () => {
    const key = "sk-" + "a1B2".repeat(12);
    assert.ok(!showChanges([{ path: "k.js", before: null, after: `const k = "${key}";\n` }]).includes(key));
    const shown = showChanges([{ path: "big.js", before: null, after: lines(5000) }, { path: "small.js", before: null, after: "tiny\n" }], 2000);
    assert.ok(shown.includes("+tiny"));
    assert.match(shown, /\(cut, \d+ more characters in this file\)/);
    assert.ok(shown.length <= 2000);
    for (const [count, max] of [[1, 16_000], [40, 16_000], [500, 1000]]) {
      const many = Array.from({ length: count }, (_, i) => ({ path: `f${i}.js`, before: null, after: lines(2000) }));
      assert.ok(showChanges(many, max).length <= max, `${count} files`);
    }
  });

  it("handles a large rewrite of short lines", () => {
    const start = Date.now();
    const shown = showChanges([{ path: "r.js", before: "a\n".repeat(400_000), after: "b\n".repeat(400_000) }]);
    assert.ok(shown.includes("\n-a\n") && Date.now() - start < 5000);
  });
});
