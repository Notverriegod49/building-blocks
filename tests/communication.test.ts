import { it } from "node:test";
import assert from "node:assert/strict";
import {
  announce,
  digest,
  publish,
  receive,
  unanswered,
  openQuestions,
  validateUpdates,
} from "../src/swarm/communication.js";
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
  validateUpdates(restored);
  assert.equal(receive(restored, restored.tasks.c), "");
  assert.match(receive(restored, restored.tasks.d), /use v2/);
  assert.equal(restored.updates![1].from, "a");
  assert(!publish(sw, a, { ...change, to: "d" }).ok);
});
it("shares news within a crew, in small amounts, and files across teams in one workspace", () => {
  const { sw, a, b, c, d } = fixture();
  for (const [t, file] of [[a, "a.ts"], [b, "b.ts"], [c, "c.ts"], [d, "d.ts"]] as const) t.spec.inputs = { files: [file] };
  sw.blackboard.contracts = {};
  sw.blackboard.plan = { teams: [{ team_id: "dev" }, { team_id: "c", like: "dev" }, { team_id: "d" }] } as never;
  announce(sw, a);
  assert(publish(sw, a, { kind: "warning", body: "The date parser drops time zones" }).ok);
  assert(publish(sw, a, { kind: "blocker", body: "Stuck on my own file" }).ok);
  assert.match(receive(sw, b), /time zones/);
  const news = receive(sw, c);
  assert.match(news, /time zones/, "A team copied from the same one does the same kind of work.");
  assert.doesNotMatch(news, /Stuck|Edit a\.ts/);
  assert.equal(receive(sw, d), "", "Other teams aren't interrupted.");
  assert(publish(sw, c, { kind: "question", to: "a", body: "Which parser?" }).ok);

  assert.equal(digest(sw, c, true).text, "", "News alone never reopens a review.");
  for (let i = 0; i < 12; i++) publish(sw, i % 2 ? a : b, { kind: "decision", body: "Decision " + i });
  const rows = () => receive(sw, c).split("\n").filter((line) => line.startsWith("{")).length;
  assert.deepEqual([rows(), rows(), rows(), rows()], [3, 3, 1, 0]);
  sw.limits.messages_per_agent = 100;
  sw.updates!.push(...Array.from({ length: 70 }, (_, i) => ({ ...sw.updates!.at(-1)!, id: "late" + i, body: "Late " + i })));
  const restored = structuredClone(sw);
  validateUpdates(restored);
  assert.equal(receive(restored, restored.tasks.c), "", "Later news doesn't lift the limit.");

  (sw as { execution?: object }).execution = {};
  const shared = fixture();
  shared.sw.blackboard.contracts = {};
  Object.assign(shared.sw, { execution: {} });
  announce(shared.sw, shared.a);
  assert.match(receive(shared.sw, shared.d), /shared\.ts/, "One workspace means one shared.ts.");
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

it("protects direct dependencies in a crowded digest and scopes full reads", () => {
  const { sw, a, b, c } = fixture();
  b.spec.depends_on = ["a"];
  sw.limits.digest_chars = 385;
  const text = "v2 " + "x".repeat(220) + " Bearer fakepassword";
  publish(sw, a, { kind: "interface_change", body: text });
  for (let i = 0; i < 8; i++) publish(sw, c, { kind: "interface_change", body: "other change " + i });
  const preview = digest(sw, b);
  assert(preview.text.length <= 385);
  assert.match(preview.text, /v2/);
  const read = { read: preview.ids[0] };
  assert(!publish(sw, c, read).ok);
  receive(sw, b);
  const full = JSON.stringify(publish(sw, b, read));
  assert.match(full, /REDACTED/);
  assert.doesNotMatch(full, /fakepassword/);
  sw.updates![0].from = "orchestrator";
  assert.throws(() => validateUpdates(sw), /Invalid checkpoint update/);
});

it("accepts one direct answer across a contract and preserves a paid claim", () => {
  const { sw, a, c } = fixture();
  publish(sw, a, { kind: "question", to: "c", body: "Which field?" });
  const q = [...openQuestions(sw, c)][0];
  assert.match(receive(sw, c), /Which field/);
  q.attempted = true;
  sw.answer_calls = 1;
  const copy = structuredClone(sw);
  validateUpdates(copy);
  assert.equal([...openQuestions(copy)][0].attempted, true);
  assert.equal(receive(copy, copy.tasks.c), "");
  assert(publish(sw, c, { kind: "answer", reply_to: q.id, body: "item_id" }).ok);
  assert.match(receive(sw, a), /item_id/);
  assert(!publish(sw, a, { kind: "question", reply_to: q.id, to: "c", body: "Again?" }).ok);
  assert.equal(openQuestions(sw).size, 0);
  validateUpdates(sw);
});
