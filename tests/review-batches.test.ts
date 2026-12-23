import { it } from "node:test";
import { readCheckpoint } from "../src/swarm/checkpoint-journal.js";
import type { SwarmRecord } from "../src/types.js";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { runAutonomousSwarm } from "../src/swarm/autonomy.js";
import { SwarmAdapterError } from "../src/types.js";
import type { RoleProfile } from "../src/types.js";
const floor = { min_teams: 1, min_specialists: 1 };
const profile: RoleProfile = {
  profile_id: "clarification", domain: "Editing", description: "Copy editing", keywords: ["clarification"],
  orchestrator_title: "Editor", orchestrator_persona: "Coordinate review.",
  team_templates: [{
    team_id: "copy", name: "Copy", lead_title: "Lead", lead_persona: "Lead editors.",
    mandate: "Proofread", specialists: [{ role_id: "editor", title: "Editor", persona: "Edit text.",
      skills: ["Editing"], typical_tasks: ["Edit"], outputs: ["Article"], default_count: 4 }],
    produces: ["Article"], consumes: [], optional: false, scale_rule: "four editors",
  }],
  cross_cutting_teams: [], integration_order: ["copy"],
  acceptance_gates: [{ gate_id: "quality", owner: "orchestrator", criteria: ["Reviewed"] }],
  min_staffing: { S: floor, M: floor, L: floor, XL: floor },
};
const init = {
  models: { local: { provider: "mock", model: "local" } },
  model_bindings: { tiers: { orchestrator: "local", team_lead: "local", specialist: "local" } },
  skip_validation_pings: true, budgets: { token_budget_total: 100000 },
};
const request = "Edit the article using UK spelling.";
const task = { specialist_role: "editor", objective: "Draft article", acceptance: ["Reviewed"], output_spec: "JSON" };
const pass = { gate_id: "quality", passed: true };
const accept = { verdict: "accept", feedback: [], rationale: "OK" };
const tasks = [0, 1, 2].map(i => ({ ...task, objective: "Edit " + i }));
const options = { request, profile_hint: profile.profile_id, complexity: "M" as const };
type Entry = typeof accept & { task_id: string; attempt: number };
function fixture(opts: {
  answer?: (entries: Entry[], n: number) => Entry[];
  assignments?: (typeof task & { depends_on_local?: number[] })[];
  payload?: number;
  failAlias?: string;
  judge?: (alias: string, prompt: string) => unknown;
  human?: boolean;
  change?: (alias: string, prompt: string) => unknown;
} = {}) {
  const { registry } = createDefaultAdapterRegistry();
  const reviews: { alias: string; objectives: string[]; text: string }[] = [];
  registry.register(new MockAdapter("mock", async (req, entry, ctx) => {
    const part = req.messages[0].content[0];
    const text = part.type === "text" ? part.text : "";
    const reply = (json: Record<string, unknown>) => ({ json, text: JSON.stringify(json), usage: { input_tokens: 100, output_tokens: 100 } });
    if (text.startsWith("# DECISION REQUEST: CHANGE_REVIEW")) return reply({ findings: opts.change!(entry.alias!, text) });
    if (text.includes("REQUEST: RUBRIC")) return reply({ scores: opts.judge!(entry.alias!, text) });
    if (ctx.tier === "orchestrator") return reply(text.includes("REQUEST: PLAN")
      ? { action: "approve_suggested", rationale: "OK" }
      : { action: "deliver", gate_results: [pass], rationale: "OK" });
    if (ctx.tier === "specialist") return reply({ status: "complete", deliverable: { result: "x".repeat(opts.payload ?? 3) + "end" },
      assumptions: [], needs: [], self_check: { passed: true, notes: "checked" } });
    if (!text.includes("REQUEST: REVIEW")) return reply({ action: "dispatch_tasks", tasks: opts.assignments ?? tasks, rationale: "Edit" });
    const data = JSON.parse(text.split("# CONTEXT (JSON)\n")[1]);
    reviews.push({ alias: entry.alias!, objectives: (data.tasks ?? [data]).map((t: typeof task) => t.objective), text });
    if (entry.alias === opts.failAlias) throw new SwarmAdapterError({ code: "model_not_found", message: "offline", retryable: false });
    if (!data.tasks) return reply(accept);
    const entries = data.tasks.map(({ task_id, attempt }: Entry) => ({ ...accept, task_id, attempt }));
    return reply({ reviews: opts.answer?.(entries, reviews.length) ?? entries });
  }));
  const { coordinator: c } = createBuildingBlocksServer({ adapters: registry });
  const configured = structuredClone(profile);
  if (opts.judge) configured.acceptance_gates[0].rubric = [
    { name: "accurate" }, { name: "style", max: 5, threshold: 4 },
  ];
  if (opts.human) configured.acceptance_gates.push({ gate_id: "confirm", owner: "orchestrator", criteria: [], requires_human: true });
  c.profiles.register(configured);
  const run = (size = 4, extra = {}, max_model_calls = 100) => runAutonomousSwarm(c, { ...options, max_model_calls, ...(opts.change ? { change_review: "full", change_review_passes: ["security"] } : {}),
    init: { ...init, limits: size ? { review_batch_size: size } : {}, ...extra } });
  return { c, run, reviews };
}

it("defaults to batches, allows singles, rejects oversized limits and never waits for a dependent", async () => {
  const batched = fixture();
  assert.equal((await batched.run(0)).status, "delivered");
  assert.deepEqual(batched.reviews.map(r => r.objectives.length), [3]);
  const single = fixture();
  assert.equal((await single.run(1)).status, "delivered");
  assert.deepEqual(single.reviews.map(r => r.objectives.length), [1, 1, 1]);
  await assert.rejects(fixture().run(5), /review_batch_size/);
  const { run, reviews } = fixture({ assignments: [tasks[0], tasks[1], { ...tasks[2], depends_on_local: [0] }] });
  assert.equal((await run()).status, "delivered");
  assert.deepEqual(reviews.map(r => r.objectives), [["Edit 0", "Edit 1"], ["Edit 2"]]);
  assert.match(reviews[0].text, /untrusted data/);
});

for (const problem of ["missing", "duplicate", "unknown", "stale"]) {
  it("retries invalid entries atomically - " + problem, async () => {
    const { c, run, reviews } = fixture({ answer(entries, n) {
      if (n > 1) return entries;
      if (problem === "missing") entries.pop();
      if (problem === "duplicate") entries[0] = entries[1];
      if (problem === "unknown") entries[0].task_id = "unknown";
      if (problem === "stale") entries[0].attempt++;
      return entries;
    } });
    const r = await run();
    assert.equal(r.status, "delivered", r.failure_reason ?? "");
    assert.equal(reviews.length, 2);
    assert.match(reviews[1].text, /Correct the previous decision/);
    assert.equal(c.eventPage(r.swarm_id, 0, 10, "review_recorded").events.length, 3);
  });
}

it("falls back after three mistakes and respects the call cap even during retries", async () => {
  for (const cap of [100, 7]) {
    const { run, reviews } = fixture({ answer: () => [] });
    const r = await run(4, {}, cap);
    assert.deepEqual(reviews.map(r => r.objectives.length), cap === 7 ? [3, 3] : [3, 3, 3, 1, 1, 1]);
    assert.equal(r.status, cap === 7 ? "call_cap_reached" : "delivered");
  }
  const { run, reviews } = fixture();
  const r = await run(4, {}, 7);
  assert.equal(r.status, "delivered", r.failure_reason ?? "");
  assert.equal(reviews.length, 1);
});

it("maps reversed mixed verdicts by identity and re-reviews a revision alone", async () => {
  const { c, run, reviews } = fixture({ answer(entries) {
    entries[0].verdict = "revise";
    entries[1].verdict = "reject";
    return entries.reverse();
  } });
  const r = await run();
  const records = Object.values(c.getSwarm(r.swarm_id).tasks).sort((a,b) => a.spec.objective.localeCompare(b.spec.objective));
  assert.deepEqual(records.map(t => t.reviews.map(v => v.verdict)), [["revise", "accept"], ["reject"], ["accept"]]);
  assert.deepEqual(reviews[1].objectives, ["Edit 0"]);
  assert.match(reviews[1].text, /prior_reviews.*revise/);
  assert.equal(c.eventPage(r.swarm_id, 0, 10, "review_recorded").events.length, 4);
});

it("splits by context and by size without shortening the payload", async () => {
  const small = { local: { ...init.models.local, context_window: 8_000 } };
  for (const [payload, models] of [[8_000, small], [15_000, init.models]] as const) {
    const { run, reviews } = fixture({ payload });
    const r = await run(4, { models });
    assert.equal(r.status, "delivered", r.failure_reason ?? "");
    assert.deepEqual(reviews.map(r => r.objectives.length), [2, 1], `${payload} characters`);
    for (const review of reviews) assert.equal(review.text.split("x".repeat(payload) + "end").length - 1, review.objectives.length);
  }
});

it("refuses an unfunded review before sending its large prompt", async () => {
  const { run, reviews, c } = fixture({ payload: 10000 });
  const r = await run(4, { budgets: { token_budget_total: 6000 } });
  assert.equal(r.status, "budget_exhausted");
  assert.equal(reviews.length, 0);
  assert.equal(Object.values(c.getSwarm(r.swarm_id).tasks).filter(t => t.status === "awaiting_review").length, 3);
});

it("keeps private work single and verifies independent family on the actual fallback", async () => {
  const priv = fixture();
  const result = await priv.run(4, { privacy: { default_private: true }, models: { local: { ...init.models.local, tags: ["private"] } } });
  assert.equal(result.status, "delivered", result.failure_reason ?? "");
  assert.deepEqual(priv.reviews.map(r => r.objectives.length), [1, 1, 1]);
  const { run, c, reviews } = fixture({ failAlias: "second" });
  const r = await run(4, { review_policy: "different_family", models: { ...init.models,
    second: { provider: "mock", model: "second" }, third: { provider: "mock", model: "third" } },
    fallbacks: { second: ["local", "third"] } });
  assert.equal(r.status, "delivered", r.failure_reason ?? "");
  assert.deepEqual(reviews.map(r => r.alias), ["second", "third"]);
  assert.ok(Object.values(c.getSwarm(r.swarm_id).tasks).every(t => t.reviews[0].model_alias === "third" && t.reviews[0].different_family));
});

it("resumes a checkpoint between decisions without replaying the first verdict", async () => {
  const { c, run } = fixture();
  const record = c.reviewTask.bind(c);
  const file = crypto.randomUUID() + ".json";
  let saved = false;
  c.reviewTask = async (...args) => {
    const result = await record(...args);
    if (!saved) {
      const sw = readCheckpoint(c.getSwarm(args[0].swarm_id).checkpoint_path!) as SwarmRecord;
      sw.checkpoint_path = join(process.env.BUILDING_BLOCKS_CHECKPOINT_DIR!, file);
      writeFileSync(sw.checkpoint_path, JSON.stringify(sw));
      saved = true;
    }
    return result;
  };
  const original = await run(4, { checkpoint_path: crypto.randomUUID() + ".json" });
  assert.ok(saved, JSON.stringify(original.failure_reason));
  const next = fixture();
  const sw = await next.c.resumeSwarm(file);
  assert.equal(Object.values(sw.tasks).filter(t => t.status === "accepted").length, 1);
  const r = await runAutonomousSwarm(next.c, { swarm_id: sw.swarm_id });
  assert.equal(r.status, "delivered", r.failure_reason ?? "");
  assert.deepEqual(next.reviews.map(r => r.objectives), [["Edit 1", "Edit 2"]]);
  assert.ok(Object.values(sw.tasks).every(t => t.reviews.length === 1 && t.execution_attempts === 1));
});

it("compares planted defects in both modes with mock reviews only", async () => {
  const { compareReviews } = await import("../scripts/review-comparison.js");
  const mock = new MockAdapter("mock", req => {
    const part = req.messages[0].content[0];
    assert.equal(part.type, "text");
    const data = JSON.parse(part.text.split("# CONTEXT (JSON)\n")[1]);
    type Notice = Entry & { deliverable: { sentence: string } };
    const judge = (t: Notice) => ({ ...accept, verdict: t.deliverable.sentence.includes("12 kg") ? "accept" : "reject" });
    const json = data.tasks ? { reviews: data.tasks.map((t: Notice) => ({ task_id: t.task_id, attempt: t.attempt, ...judge(t) })) } : judge(data);
    return { json, text: JSON.stringify(json) };
  });
  const rows = await compareReviews(init.models.local, mock);
  assert.equal(mock.calls.length, 4);
  assert.deepEqual(rows.map(r => [r.single, r.batch]), [["accept", "accept"], ["reject", "reject"], ["reject", "reject"]]);
});

it("splits incompatible families and isolates a private task within a public team", async () => {
  for (const privateTask of [false, true]) {
    const { c, run, reviews } = fixture();
    const dispatch = c.dispatchTask.bind(c);
    c.dispatchTask = params => dispatch(params.task.objective === "Edit 2" ? {
      ...params, task: { ...params.task, ...(privateTask ? { private: true } : { model: "other" }) },
    } : params);
    const r = await run(4, { review_policy: "different_family", models: {
      local: { ...init.models.local, tags: ["private"] }, other: { provider: "mock", model: "other", tags: ["private"] },
    } });
    assert.equal(r.status, "delivered", r.failure_reason ?? "");
    assert.deepEqual(reviews.map(r => r.objectives), [["Edit 0", "Edit 1"], ["Edit 2"]]);
    assert.deepEqual(reviews.map(r => r.alias), ["other", privateTask ? "other" : "local"]);
  }
});

it("checks past authors on every member before sending any batch", async () => {
  const { c, run, reviews } = fixture();
  const dispatch = c.dispatchTask.bind(c);
  c.dispatchTask = async params => {
    const result = await dispatch(params);
    const task = c.getSwarm(params.swarm_id).tasks[result.task_id];
    if (task.spec.objective === "Edit 2") task.authors!.unshift({ ...task.authors![0], agent_id: "copy_lead" });
    return result;
  };
  const r = await run();
  assert.equal(r.status, "awaiting_human");
  assert.equal(reviews.length, 0);
});

const accurate = { name: "accurate", value: true, reason: "Matches" };
const style = { name: "style", value: 4, reason: "Readable" };

it("routes rubric decisions independently, retries invalid names and persists scores through a pause", async () => {
  let calls = 0;
  const { c, run } = fixture({ human: true, judge(alias, text) {
    assert.equal(alias, "second");
    assert.match(text, /untrusted data/);
    assert.match(text, /xxxend/);
    calls++;
    return calls === 1 ? [accurate] : calls === 2 ? [accurate, accurate] : [style, accurate];
  } });
  const r = await run(4, { checkpoint_path: crypto.randomUUID() + ".json", review_policy: "different_family", privacy: { default_private: true }, models: {
    local: { ...init.models.local, tags: ["private"] }, external: { provider: "mock", model: "external" },
    second: { provider: "mock", model: "second", tags: ["private"] },
  } });
  assert.equal(r.status, "awaiting_human", r.failure_reason ?? "");
  const file = crypto.randomUUID() + ".json";
  const snapshot = readCheckpoint(c.getSwarm(r.swarm_id).checkpoint_path!) as SwarmRecord;
  snapshot.checkpoint_path = join(process.env.BUILDING_BLOCKS_CHECKPOINT_DIR!, file);
  writeFileSync(snapshot.checkpoint_path, JSON.stringify(snapshot));
  const next = fixture({ human: true, judge() { calls++; return []; } });
  await next.c.resumeSwarm(file, { review_policy: "different_family" });
  const resumed = await runAutonomousSwarm(next.c, { swarm_id: r.swarm_id, human_gate_results: [{ gate_id: "confirm", passed: true }] });
  assert.equal(resumed.status, "delivered", resumed.failure_reason ?? "");
  assert.equal(calls, 3);
  const result = resumed.final!.gate_results[0];
  assert.equal(result.trust, "model_asserted");
  assert.equal(result.judge_alias, "second");
  assert.deepEqual(result.scores, [style, accurate]);
});

it("an integration claim cannot rescue a low score or exhausted malformed rubric", async () => {
  for (const [entry, expected] of [[{ ...style, value: 3 }, 1], [{ ...style, name: "unknown" }, 3],
    [{ ...style, value: 6 }, 3], [{ ...style, reason: "" }, 3]] as const) {
    let calls = 0;
    const r = await fixture({ judge() { calls++; return [accurate, entry]; } }).run();
    assert.equal(r.status, "terminated", r.failure_reason ?? "");
    assert.equal(calls, expected);
    assert.equal(r.gate_results![0].passed, false);
    assert.equal(r.gate_results![0].trust, "model_asserted");
  }
});

it("applies the shared call cap to rubric judgments and rejects minimum trust", async () => {
  let calls = 0;
  const judge = () => { calls++; return [accurate, style]; };
  const capped = await fixture({ judge }).run(4, {}, 6);
  assert.equal(capped.status, "call_cap_reached");
  const refused = await fixture({ judge }).run(4, { minimum_gate_trust: "executable_or_human" });
  assert.match(refused.failure_reason ?? "", /minimum_gate_trust/);
  assert.equal(calls, 0);
});

it("delivers with a coverage gap when a reviewer never gives a usable answer", async () => {
  const result = await fixture({ change: () => "bad" }).run(1);
  assert.equal(result.status, "delivered", result.failure_reason ?? "");
  assert.equal(result.change_review?.complete, false);
  assert.match(result.change_review!.skipped[0], /no usable review/);
});

it("routes change passes privately across families, retries malformed output and resumes after human approval", async () => {
  const aliases: string[] = [];
  const { c, run } = fixture({ human: true, change(alias) {
    aliases.push(alias);
    return aliases.length < 3 ? "bad" : [];
  } });
  const result = await run(1, { review_policy: "different_family", privacy: { default_private: true },
    checkpoint_path: crypto.randomUUID() + ".json", models: {
      local: { ...init.models.local, tags: ["private"] }, external: { provider: "mock", model: "external" },
      second: { provider: "mock", model: "second", tags: ["private"] },
    } });
  assert.equal(result.status, "awaiting_human", result.failure_reason ?? "");
  assert.deepEqual(aliases, ["second", "second", "second", "second"]);
  const file = crypto.randomUUID() + ".json";
  const snapshot = readCheckpoint(c.getSwarm(result.swarm_id).checkpoint_path!) as SwarmRecord;
  snapshot.checkpoint_path = join(process.env.BUILDING_BLOCKS_CHECKPOINT_DIR!, file);
  writeFileSync(snapshot.checkpoint_path, JSON.stringify(snapshot));
  const next = fixture({ human: true, change() { aliases.push("repeated"); return []; } });
  await next.c.resumeSwarm(file, { review_policy: "different_family" });
  const resumed = await runAutonomousSwarm(next.c, { swarm_id: result.swarm_id, human_gate_results: [{ gate_id: "confirm", passed: true }] });
  assert.equal(resumed.status, "delivered", resumed.failure_reason ?? "");
  assert.equal(aliases.length, 4);
  assert.equal(resumed.change_review?.trust, "model_asserted");
});

it("shows shared reference material once in a batch, and never less of it than a single review", async () => {
  const f = fixture({ assignments: tasks.map((t, i) => ({ ...t, reference_material: i ? [0, 1] : [1] })) });
  const result = await f.run(4, { reference_material: ["a".repeat(10_000), "b".repeat(10_000), "unused"] });
  assert.equal(result.status, "delivered", result.failure_reason ?? "");
  const batch = f.reviews.find(r => r.objectives.length === 3)!;
  const context = JSON.parse(batch.text.split("# CONTEXT (JSON)\n")[1]);
  assert.deepEqual(context.reference_material.map((item: { index: number; text: string }) => [item.index, item.text.length]), [[0, 10_000], [1, 10_000]]);
  assert.deepEqual(context.tasks.map((t: { reference_material: number[] }) => t.reference_material), [[1], [0, 1], [0, 1]]);
});

it("reviews tasks apart when their reference items don't fit together", async () => {
  const f = fixture({ assignments: tasks.slice(0, 2).map((t, i) => ({ ...t, reference_material: [i] })) });
  const items = ["a".repeat(16_000) + "END A", "b".repeat(18_000) + "END B"];
  assert.equal((await f.run(4, { reference_material: items })).status, "delivered");
  assert.deepEqual(f.reviews.map(r => r.objectives.length), [1, 1]);
  assert.ok(f.reviews.every((r, i) => r.text.includes(i ? "END B" : "END A") || r.text.includes(i ? "END A" : "END B")));
});
