import test from "node:test";
import assert from "node:assert/strict";
import { graph } from "./graph.js";
import { demo } from "./demo.js";
test("connects every agent to its parent and shows all routed providers", () => {
  const g = graph(demo);
  assert.equal(g.nodes.length, 10);
  assert.equal(g.edges.length, 9);
  assert.equal(new Set(g.nodes.map((n) => n.provider)).size, 3);
  assert.deepEqual(
    g.edges.filter((e) => e.from === "art").map((e) => e.to),
    ["concept", "costume"],
  );
});
test("resolves team addresses, task overrides, reviews and calls", () => {
  const run = structuredClone(demo);
  run.blackboard.messages = [
    { from: "orchestrator", to: "team:art", body: "Brief" },
  ];
  run.tasks = {
    a: {
      agent_id: "concept",
      team_id: "art",
      spec: { objective: "Sketch" },
      status: "accepted",
      produced_by: { provider: "local", model_used: "small" },
      reviews: [{ verdict: "accept", feedback: ["ok"] }],
    },
  };
  run.call_logs = [
    {
      agent_id: "concept",
      provider: "local",
      model_used: "small",
      latency_ms: 5,
    },
  ];
  const g = graph(run);
  assert.equal(g.nodes.find((n) => n.id === "concept").model, "small");
  assert.deepEqual(
    g.events.map((e) => [e.type, e.from, e.to]),
    [
      ["Message", "o", "art"],
      ["Task", "art", "concept"],
      ["Review", "art", "concept"],
      ["Model call", "concept", "local"],
    ],
  );
});
test("accepts early checkpoints and rejects unrelated JSON", () => {
  assert.equal(
    graph({ swarm_id: "s", teams: {}, blackboard: {} }).nodes.length,
    1,
  );
  assert.throws(() => graph({}));
});
import { xl, advance } from "./xl.js";
test("XL roster has visible objectives and changing review states", () => {
  const before = graph(xl);
  assert.equal(before.nodes.length, 51);
  assert.equal(before.nodes.filter((n) => n.tier === 1).length, 10);
  assert.equal(before.nodes.filter((n) => n.tier === 2).length, 40);
  assert.ok(
    before.nodes.every((n) => n.work && n.work !== "No recorded assignment"),
  );
  advance();
  const after = graph(xl);
  assert.equal(
    after.nodes.filter((n, i) => n.status !== before.nodes[i].status).length,
    1,
  );
  assert.equal(after.events[0].type, "Message");
});
test("running work takes precedence over a newer queued assignment", () => {
  const run = structuredClone(demo);
  run.tasks.future = {
    ...run.tasks.body,
    spec: { objective: "Next" },
    status: "queued",
    created_at: new Date().toISOString(),
  };
  assert.equal(
    graph(run).nodes.find((n) => n.id === "body").work,
    run.tasks.body.spec.objective,
  );
});
