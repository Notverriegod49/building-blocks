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
} = {}) {
  const { registry } = createDefaultAdapterRegistry();
  const reviews: { alias: string; objectives: string[]; text: string }[] = [];
  registry.register(new MockAdapter("mock", async (req, entry, ctx) => {
    const part = req.messages[0].content[0];
    const text = part.type === "text" ? part.text : "";
    const reply = (json: Record<string, unknown>) => ({ json, text: JSON.stringify(json), usage: { input_tokens: 100, output_tokens: 100 } });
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
  c.profiles.register(structuredClone(profile));
  const run = (size = 4, extra = {}, max_model_calls = 100) => runAutonomousSwarm(c, { ...options, max_model_calls,
    init: { ...init, limits: size ? { review_batch_size: size } : {}, ...extra } });
  return { c, run, reviews };
}

it("defaults to singles, rejects oversized limits and never waits for a dependent", async () => {
  const single = fixture();
  assert.equal((await single.run(0)).status, "delivered");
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

it("splits by context without shortening the payload", async () => {
  const { run, reviews } = fixture({ payload: 42000 });
  const r = await run();
  assert.equal(r.status, "delivered", r.failure_reason ?? "");
  assert.deepEqual(reviews.map(r => r.objectives.length), [2, 1]);
  for (const review of reviews) assert.equal(review.text.split("x".repeat(42000) + "end").length - 1, review.objectives.length);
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
