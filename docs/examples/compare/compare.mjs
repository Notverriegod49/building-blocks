import assert from "node:assert/strict";
import { words as baseline } from "./old.mjs";
import { words as candidate } from "./new.mjs";

const inputs = ["", "  ", "one", " a  b ", "caf\u00e9\tand\ntea"];
for (const [index, input] of inputs.entries()) {
  assert.deepStrictEqual(candidate(input), baseline(input), `Word list differs on fixture ${index}`);
}
console.log(`Matched ${inputs.length} fixtures.`);
