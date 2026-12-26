import assert from "node:assert/strict";
import { it } from "node:test";
import { measure } from "../bench/efficiency.mts";

/**
 * Estimated input tokens per task in the mock benchmark, as published in
 * ROADMAP.md and docs/communication.md. When a change moves one on purpose, say
 * why in the pull request and update the number here and in the docs.
 */
const PUBLISHED = [
  { name: "single reviews", tasks: 46, batch: 1, input: 3462 },
  { name: "batched reviews", tasks: 46, batch: 4, input: 3026 },
  { name: "batched reviews", tasks: 100, batch: 4, input: 2490 },
  { name: "an interface change", tasks: 46, batch: 1, change: true, input: 2353 },
];
const TOLERANCE = 0.03;

for (const { name, tasks, batch, change, input } of PUBLISHED) {
  it(`keeps input per task near the published figure for ${tasks} tasks with ${name}`, async () => {
    const { input_per_task } = await measure(tasks, undefined, batch, change);
    const drift = input_per_task / input - 1;
    assert.ok(Math.abs(drift) <= TOLERANCE,
      `Input per task is ${Math.round(input_per_task)}, ${Math.abs(drift * 100).toFixed(1)}% ${drift > 0 ? "above" : "below"} the published ${input}. ` +
      "If that is intended, update this test, ROADMAP.md and docs/communication.md.");
  });
}
