import { it } from "node:test";
import assert from "node:assert/strict";
import { announce, digest, publish, receive, unanswered, openQuestions } from "../src/swarm/communication.js";
import { limitErrors } from "../src/routing/router.js";
import type { SwarmRecord, TaskRecord } from "../src/types.js";

function fixture() {
  const tasks = ["a", "b", "c", "d"].map(
    (id, i) =>
      ({
        task_id: id,
        agent_id: id,
        team_id: i < 2 ? "dev" : id,
        spec: { objective: "Edit", inputs: { files: ["shared.ts"] } },
      }) as unknown as TaskRecord,
  );
  const sw = {
    limits: {},
    config: {},
    tasks: Object.fromEntries(tasks.map((t) => [t.task_id, t])),
    teams: Object.fromEntries(
      ["dev", "c", "d"].map((team_id) => [
        team_id,
        { team_id, specialists: tasks.filter((t) => t.team_id === team_id) },
      ]),
    ),
    blackboard: { contracts: { wire: { from_team: "dev", to_team: "c" } } },
  } as unknown as SwarmRecord;
  const [a, b, c, d] = tasks;
  return { sw, a, b, c, d };
}
it("routes overlap, contract and dependency data once across serialization", () => {
  const { sw, a, b, c, d } = fixture();
  announce(sw, a);
  assert.match(receive(sw, b), /shared.ts/);
  assert.equal(receive(sw, c), "");
  const change = { kind: "interface_change", body: "use v2", from: "system" };
  assert(publish(sw, a, change).ok);
  assert(!publish(sw, a, change).ok);
  assert.match(receive(sw, c), /use v2/);
  assert.equal(receive(sw, d), "");
  d.spec.depends_on = ["a"];
  const restored = structuredClone(sw);
  assert.equal(receive(restored, restored.tasks.c), "");
  assert.match(receive(restored, restored.tasks.d), /use v2/);
  assert.equal(restored.updates![1].from, "a");
  assert(!publish(sw, a, { ...change, to: "d" }).ok);
});
it("private intents, updates, questions, references and answers stay private", () => {
  const { sw, a, b, c } = fixture();
  a.spec.private = true;
  announce(sw, a);
  publish(sw, a, { kind: "warning", body: "hidden" });
  publish(sw, a, { kind: "question", to: "c", body: "hidden?" });
  const q = [...openQuestions(sw)][0];
  assert.equal(receive(sw, b), "");
  assert.equal(digest(sw, c).text, "");
  assert(!publish(sw, c, { kind: "answer", reply_to: q.id, body: "no" }).ok);
  c.spec.private = true;
  assert.match(receive(sw, c), /hidden/);
  assert(publish(sw, c, { kind: "answer", reply_to: q.id, body: "secret reply" }).ok);
  assert.match(receive(sw, a), /secret reply/);
  assert.equal(receive(sw, b), "");
  assert(!publish(sw, b, { read: sw.updates!.at(-1)!.id }).ok);
  assert(!publish(sw, c, { kind: "answer", reply_to: q.id, body: "again" }).ok);
});
it("limits and deadlines fail closed without invalidating the task", () => {
  const { sw, a, b } = fixture();
  assert.equal(limitErrors({ digest_chars: -1, communication: 1, answer_calls: 999 }).length, 3);
  sw.limits.messages_per_agent = 1;
  for (const bad of [null, { kind: "approve", body: "pass" }, { kind: "warning", body: "x".repeat(513) }])
    assert(!publish(sw, a, bad).ok);
  assert(publish(sw, a, { kind: "question", to: "b", body: "v2?" }).ok);
  assert(!publish(sw, a, { kind: "warning", body: "more" }).ok);
  const q = [...openQuestions(sw)][0];
  q.deadline = 1;
  assert.equal(receive(sw, b), "");
  unanswered(sw, q);
  assert.match(receive(sw, a), /unanswered/);
  sw.limits.communication = false;
  announce(sw, b);
  assert(!b.intent_id);
  assert(!publish(sw, b, { kind: "decision", body: "done" }).ok);
});
