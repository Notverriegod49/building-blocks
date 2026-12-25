import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { MockAdapter } from "../src/adapters/mock.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { reviewChange } from "../src/swarm/change-review.js";
import { distinct } from "../src/swarm/defects.js";
import { InvalidDecision } from "../src/decision-errors.js";
import { runAutonomousSwarm } from "../src/swarm/autonomy.js";
import { describe as pullRequest } from "../src/swarm/pull-request.js";
import { processView } from "../src/viewer/process.js";

const BUG = "export const add = (a, b) => a - b;";
const defect = (file: string) => ({ file, line: 1, severity: "major", claim: "add subtracts", evidence: "a - b", suggested_fix: "Use a + b" });

/** Two accepted tasks, one with a bug. `orchestrator: "m"` gives the server a model it can call for reviews. */
async function start(t: TestContext, opts: { orchestrator?: string; init?: object; fixedFile?: string; submit?: () => object; review?: (text: string, model: string) => object; workspace?: boolean } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), "host-review-")));
  fs.mkdirSync(path.join(root, "app"));
  const asked: string[] = [];
  const mock = new MockAdapter("mock", (req, entry, ctx) => {
    const text = (req.messages.at(-1)!.content[0] as { text: string }).text;
    if (ctx.agent_id.startsWith("change_reviewer_")) {
      asked.push(entry.model!);
      return { json: opts.review?.(text, entry.model!) ?? { findings: [] } };
    }
    const fixed = JSON.stringify(req).includes("untrusted_findings"), second = JSON.stringify(req).includes("Build b");
    const file = second ? "b.mjs" : fixed && opts.fixedFile || "a.mjs", source = fixed ? BUG.replace("-", "+") : second ? "export const one = 1;" : BUG;
    const submit = { status: "complete", deliverable: { path: file, source }, assumptions: [], needs: [], self_check: { passed: true, notes: "" }, ...opts.submit?.() };
    if (!opts.workspace) return { json: submit };
    if (req.messages.length < 2 && !fs.existsSync(path.join(root, "app", file))) return { stop_reason: "tool_use", tool_calls: [{ id: "w", name: "fs_write", input: { path: file, content: source } }] };
    return { stop_reason: "tool_use", tool_calls: [{ id: "s", name: "__submit_structured_output", input: submit }] };
  });
  const { registry } = createDefaultAdapterRegistry();
  registry.register(mock);
  const { server, coordinator } = createBuildingBlocksServer({ adapters: registry, ...(opts.workspace && { execution: { root } }) });
  const client = new Client({ name: "host-review", version: "1" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  t.after(async () => { await client.close(); await server.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const call = async (name: string, args: object): Promise<any> => {
    const result = await client.callTool({ name, arguments: args as Record<string, unknown> });
    const text = (result.content as { text: string }[])[0].text;
    if (result.isError) throw new Error(text);
    return JSON.parse(text);
  };
  const { swarm_id } = await call("swarm_init", { request: "Refactor the parser code", profile_hint: "code_change", complexity: "S", skip_validation_pings: true,
    models: { m: { provider: "mock", model: "maker", family: "one" }, judge: { provider: "mock", model: "judge", family: "two" } },
    model_bindings: { tiers: { orchestrator: opts.orchestrator ?? "host", team_lead: "host", specialist: "m" } },
    ...(opts.workspace && { execution: { workspace: "app", allow: { "*": ["fs_read", "fs_write"] } } }), ...opts.init });
  await call("swarm_plan", { swarm_id });
  await call("swarm_spawn_team", { swarm_id });
  const sw = coordinator.getSwarm(swarm_id);
  const team = Object.values(sw.teams)[0];
  const make = async (name: string, extra: object = {}) => {
    const task = await call("swarm_dispatch", { swarm_id, team_id: team.team_id, specialist_role: team.specialists[0].role_id, ...extra,
      task: { objective: "Build " + name, output_spec: "path and source", acceptance: ["works"] } });
    assert.equal(task.status, "awaiting_review", JSON.stringify(task.error));
    assert.deepEqual([Boolean(task.envelope), "raw_text" in task, "prompt_used" in task], [true, false, false], "the work is sent once");
    const accepted = await call("swarm_review", { swarm_id, task_id: task.task_id, verdict: "accept" });
    assert.ok(JSON.stringify(accepted).length < 2000, "accepting doesn't send the work back");
    return { id: task.task_id as string, message: accepted.message as string };
  };
  const review = (args: object = {}) => call("swarm_review_change", { swarm_id, ...args });
  const merge = () => coordinator.checkAndMerge({ swarm_id, gate_results: (sw.blackboard.plan?.gates ?? []).map(g => ({ gate_id: g.gate_id, passed: true })) });
  /** Subagents answer every open review at the same time. */
  const answerAll = async (findings: (brief: any) => object[], reviewer = "neon") => {
    for (let round = 0; ; round++) {
      assert.ok(round < 6, "the review never ends");
      const { open_reviews } = await review();
      if (!open_reviews.length) return review();
      await Promise.all(open_reviews.map(async ({ review_id, kind }: any) => {
        const brief = await review({ review_id, reviewer });
        const context = JSON.parse(brief.brief.split("# CONTEXT (JSON)\n")[1]);
        await review({ review_id, reviewer, ...(kind === "review" ? { findings: findings(context) } : { confirmed: context.candidates.map((_: unknown, i: number) => i) }) });
      }));
    }
  };
  return { coordinator, sw, swarm_id, team, call, make, review, merge, answerAll, asked, root };
}
const buggy = (context: any) => ["all", "correctness"].includes(context.context.pass) && context.context.files.some((f: any) => f.text.includes("a - b")) ? [defect("a.mjs")] : [];

describe("Combined review called by the orchestrator", () => {
  it("lets the orchestrator's subagents review, blocks the merge, and reviews only the fix again", async t => {
    const env = await start(t);
    const a = await env.make("a");
    assert.match(a.message, /swarm_review_change/);
    await env.make("b");
    const first = await env.review();
    assert.deepEqual([first.status, first.reviewers, first.open_count], ["waiting_for_reviewers", "yours", 1]);
    assert.deepEqual(first.open_reviews.map((r: any) => r.pass), ["all"]);
    assert.ok(JSON.stringify(first).length < 3000, "briefs stay out of the orchestrator's context");
    await assert.rejects(env.merge(), /1 still open/);

    const found = await env.answerAll(buggy);
    assert.deepEqual([found.status, found.blocking_count, found.blocking[0].task_id, found.complete], ["done", 1, a.id, true]);
    assert.match(found.next, /replaces/);
    await assert.rejects(env.merge(), /Blocking/);
    await assert.rejects(runAutonomousSwarm(env.coordinator, { swarm_id: env.swarm_id }), /can't continue/);
    assert.equal(env.sw.call_logs.some(c => c.agent_id?.startsWith("change_reviewer")), false);

    const fix = await env.make("a", { replaces: a.id });
    assert.deepEqual(env.sw.tasks[fix.id].spec.depends_on, [a.id]);
    await assert.rejects(env.make("a", { replaces: a.id }), /already replaces/);
    await assert.rejects(env.merge(), /Blocking/);
    const clean = await env.answerAll(buggy);
    assert.deepEqual([clean.blocking_count, clean.complete, clean.trust], [0, true, "host_asserted"]);
    const final = await env.merge();
    assert.deepEqual(final.team_deliverables.flatMap(d => d.artifacts.map(x => (x.deliverable as any).source)).sort(), ["export const add = (a, b) => a + b;", "export const one = 1;"]);
  });

  it("refuses answers that are made up, late or of the wrong kind, and keeps the rest", async t => {
    const env = await start(t);
    await env.make("a");
    await assert.rejects(env.review({ review_id: "rev_x" }), /No combined review has started/);
    const { open_reviews: open } = await env.review({ passes: ["correctness"] });
    assert.equal(open.length, 2);
    const id = open[1].review_id;
    await env.review({ review_id: open[0].review_id, reviewer: "one" });
    await assert.rejects(env.review({ review_id: id, findings: [{ ...defect("a.mjs"), evidence: "a * b" }] }), /findings 0 .*not in the named file/s);
    await assert.rejects(env.review({ review_id: id, confirmed: [] }), /with findings/);
    await assert.rejects(env.review({ findings: [] }), /needs its review_id/);
    const still = await env.review();
    assert.deepEqual([still.open_count, still.open_reviews[0].taken_by], [2, "one"]);
    const saved = await env.review({ review_id: id, findings: [defect("a.mjs")] });
    assert.deepEqual([saved.saved, saved.open_count], [true, 2]);
    assert.doesNotMatch(saved.next, /subagent/, "a reviewer isn't told to hand out reviews");
    await assert.rejects(env.review({ review_id: id, findings: [] }), /is not open/);
    const second = (await env.review()).open_reviews.find((r: any) => r.kind === "second_opinion");
    await env.review({ review_id: second.review_id, confirmed: [] });
    await env.review({ review_id: open[0].review_id, findings: [] });
    const done = await env.review();
    assert.deepEqual([done.status, done.blocking_count], ["done", 0], "a refuted defect doesn't block");
    // Later work makes the review out of date.
    await env.make("b");
    await assert.rejects(env.merge(), /after the combined review/);
  });

  it("calls a model of the swarm itself when it can, or the one the orchestrator names", async t => {
    const answer = (text: string) => text.includes("Try to refute") ? { confirmed: [0] } : { findings: buggy(JSON.parse(text.split("# CONTEXT (JSON)\n")[1])) };
    const own = await start(t, { orchestrator: "m", review: answer });
    await own.make("a");
    const done = await own.review();
    assert.deepEqual([done.status, done.reviewers, done.blocking_count, own.asked.length], ["done", "server", 1, 2]);
    await own.review();
    assert.equal(own.asked.length, 2, "unchanged work is not reviewed twice");

    const named = await start(t, { init: { review_policy: "different_agent" } });
    await named.make("a");
    await assert.rejects(named.review({ reviewer_model: "nobody" }), /Unknown reviewer_model/);
    await named.review({ reviewer_model: "judge" });
    assert.deepEqual(new Set(named.asked), new Set(["judge"]));
    assert.equal((await named.review()).trust, "model_asserted");
    await named.merge();
  });

  it("hands out no private code and needs a callable reviewer for different_family", async t => {
    const secret = await start(t);
    const { id } = await secret.make("a");
    secret.sw.tasks[id].spec.private = true;
    await assert.rejects(secret.review(), /private work/);
    await assert.rejects(secret.review({ reviewer_model: "judge" }));
    assert.deepEqual(secret.asked, [], "an untagged model never sees it");
    secret.sw.config.models.judge.tags = ["private"];
    assert.equal((await secret.review({ reviewer_model: "judge" })).status, "done");

    const strict = await start(t);
    await strict.make("a");
    strict.sw.config.review_policy = "different_family";
    await assert.rejects(strict.review(), /different_family needs/);
    await assert.rejects(strict.review({ reviewer_model: "m" }));
    assert.deepEqual(strict.asked, [], "the author's family can't review");
    await assert.rejects(strict.merge(), /stopped early/);
    await strict.review({ reviewer_model: "judge" });
    assert.deepEqual(new Set(strict.asked), new Set(["judge"]));
  });

  it("covers files that specialists wrote, and survives a restart", async t => {
    const env = await start(t, { workspace: true, init: { checkpoint_path: `host-review-${process.pid}.json` } });
    const file = env.sw.checkpoint_path!;
    t.after(() => { for (const f of [file, file + ".lock"]) fs.rmSync(f, { force: true }); });
    await env.make("a");
    const found = await env.answerAll(buggy);
    assert.equal(found.blocking[0].file, "a.mjs");
    fs.writeFileSync(path.join(env.root, "app", "a.mjs"), BUG.replace("-", "+"));
    const resumed = await env.coordinator.resumeSwarm(file, { execution: env.sw.execution as never });
    assert.equal(resumed.change_review!.findings.length, 1);
    assert.equal(resumed.change_review!.basis, undefined, "files may have changed while the swarm was closed");
    const clean = await env.answerAll(buggy);
    assert.equal(clean.blocking_count, 0);
  });

  it("clears findings when a correction renames its file, and takes over from a rejected one", async t => {
    const env = await start(t, { fixedFile: "sum.mjs" });
    const a = await env.make("a");
    await env.answerAll(buggy);
    const { task_id: bad } = await env.call("swarm_dispatch", { swarm_id: env.swarm_id, team_id: env.team.team_id, specialist_role: env.team.specialists[0].role_id,
      replaces: a.id, task: { objective: "Build a", output_spec: "path and source", acceptance: ["works"] } });
    env.sw.tasks[bad].status = "rejected";
    const second = await env.make("a", { replaces: a.id });
    assert.deepEqual([env.sw.tasks[bad].spec.optional, env.sw.change_review!.replacements[a.id]], [true, second.id]);
    // The first correction has a defect of its own, so a third task replaces it.
    const again = await env.answerAll(() => [{ ...defect("sum.mjs"), evidence: "a + b" }]);
    assert.deepEqual(again.blocking.map((f: any) => [f.pass, f.task_id]), [["all", second.id]]);
    await env.make("a", { replaces: second.id });
    env.sw.change_review!.cache = {};
    assert.equal((await env.answerAll(() => [])).blocking_count, 0);
    await env.merge();
  });

  it("keeps a correction private when any task is private", async t => {
    const env = await start(t);
    const a = await env.make("a"), b = await env.make("b");
    await env.answerAll(buggy);
    env.sw.tasks[b.id].spec.private = true;
    env.sw.config.models.m.tags = ["private"];
    const fix = await env.make("a", { replaces: a.id });
    assert.equal(env.sw.tasks[fix.id].spec.private, true);
  });

  it("returns the prompt when asked for it, and the new attempt after a revision", async t => {
    let blocked = false;
    const env = await start(t, { submit: () => blocked ? { status: "blocked", needs: ["The input format"] } : {} });
    const args = { swarm_id: env.swarm_id, team_id: env.team.team_id, specialist_role: env.team.specialists[0].role_id, task: { objective: "Build a", output_spec: "path and source", acceptance: ["works"] } };
    assert.match((await env.call("swarm_dispatch", { ...args, execute: false })).prompt_used, /Build a/);
    const { task_id } = await env.call("swarm_dispatch", args);
    blocked = true;
    const { task } = await env.call("swarm_review", { swarm_id: env.swarm_id, task_id, verdict: "revise", feedback: ["Handle zero"], auto_redispatch: true });
    assert.deepEqual([task.status, task.envelope.needs], ["blocked", ["The input format"]]);
    // Accepting work that conflicts can also start a new attempt. One that failed still holds the old answer.
    const shown = async (status: string) => {
      env.coordinator.reviewTask = async () => ({ task: { ...env.sw.tasks[task_id], status: status as never }, escalated: false, message: "", unblocked_tasks: [] });
      return "envelope" in (await env.call("swarm_review", { swarm_id: env.swarm_id, task_id, verdict: "accept", auto_redispatch: true })).task;
    };
    assert.deepEqual([await shown("awaiting_review"), await shown("failed"), await shown("rejected")], [true, false, false]);
  });

  it("says nobody checked a gate, whether it passes or not", async t => {
    const env = await start(t);
    await env.make("a");
    env.sw.blackboard.plan!.gates = [{ gate_id: "g", owner: "orchestrator", criteria: ["Tests pass"] }];
    const issue = { issue_id: "i", severity: "error", source: "lead", summary: "It crashes", status: "open" };
    env.sw.blackboard.issues.push(issue as never);
    assert.throws(() => env.coordinator.mergeSwarm({ swarm_id: env.swarm_id }), (e: Error) => /Nobody checked this gate, and a serious issue is open/.test(e.message) && !/It passed/.test(e.message));
    env.sw.blackboard.issues = [];
    assert.match(env.coordinator.mergeSwarm({ swarm_id: env.swarm_id }).gate_results[0].notes!, /It passed because no serious issue is open/);
  });

  it("lists minor findings and coverage gaps as known issues at delivery", async t => {
    const env = await start(t);
    await env.make("a");
    await env.answerAll(() => [{ ...defect("a.mjs"), severity: "minor", claim: "add has no test" }]);
    env.sw.change_review!.omitted = 2;
    const final = await env.merge();
    assert.deepEqual(final.known_issues.map(i => i.split(".")[0]), ["[minor] combined review: a", "[warning] combined review: 2 coverage gaps"]);
    assert.match(final.known_issues[0], /a\.mjs line 1: add has no test$/);
    const { body } = pullRequest(env.sw, final);
    assert.equal(body.split("add has no test").length, 2, "a pull request names it once");
  });

  it("drops findings about a deleted file", async t => {
    const env = await start(t, { workspace: true });
    await env.make("a");
    assert.equal((await env.answerAll(buggy)).blocking_count, 1);
    fs.rmSync(path.join(env.root, "app", "a.mjs"));
    const after = await env.review();
    assert.deepEqual([after.blocking_count, after.complete, after.skipped.includes("Deleted: a.mjs")], [0, false, true]);
  });

  it("keeps a pass with unresolved findings when the passes or the reviewer change", async t => {
    const env = await start(t, { review: () => ({ findings: [] }) });
    const a = await env.make("a");
    await env.review({ passes: ["correctness", "security", "tests"] });
    await env.answerAll(buggy);
    await env.review({ passes: ["security"] });
    assert.deepEqual(env.sw.change_review!.passes, ["correctness", "security"]);
    await assert.rejects(env.merge(), /Blocking/);
    await env.make("a", { replaces: a.id });
    const done = await env.review({ reviewer_model: "judge" });
    assert.deepEqual([done.status, done.reviewers, done.blocking_count], ["done", "server", 0]);
    await env.merge();
  });

  it("gives a small change one reviewer, sensitive code a second one, and a large change all of them", async t => {
    const env = await start(t);
    const a = await env.make("a"), b = await env.make("b"), passes = async (args = {}) => (await env.review(args)).open_reviews.map((r: any) => r.pass);
    const source = (text: string, task = a) => { env.sw.tasks[task.id].envelope!.deliverable = { path: task === a ? "a.mjs" : "b.mjs", source: text }; };
    const long = "\n// line".repeat(1_500);
    assert.deepEqual(await passes(), ["all"]);
    const { review_id } = (await env.review()).open_reviews[0];
    const { brief } = await env.review({ review_id, reviewer: "one" });
    for (const focus of ["the listed contracts", "- correctness:", "- security:", "- tests:", "- consistency:"]) assert.ok(brief.includes(focus), focus);
    source("export const login = (password) => check(password);");
    assert.deepEqual(await passes(), ["all", "security"]);
    source(long);
    source(long, b);
    assert.deepEqual([...new Set(await passes())], ["team", "correctness", "security", "tests", "consistency"]);
    source(BUG);
    source("export const one = 1;", b);
    await env.answerAll(buggy);
    await assert.rejects(env.review({ passes: ["tests"] }), /Fix the blocking findings/);
    // A change that has outgrown one reviewer is checked by all of them, and only together do they clear the finding.
    source(BUG.replace("-", "+") + long);
    source(long, b);
    const { open_reviews } = await env.review();
    assert.equal(new Set(open_reviews.map((r: any) => r.pass)).size, 5);
    await env.review({ review_id: open_reviews[0].review_id, findings: [] });
    assert.equal((await env.review()).blocking_count, 1);
    assert.equal((await env.answerAll(() => [])).blocking_count, 0);
    assert.deepEqual([...new Set(await passes({ passes: ["tests"] }))], []);
  });

  it("keeps a security finding when its own reviewer fails, whatever the other one says", async t => {
    const env = await start(t);
    const a = await env.make("a"), login = (code: string) => `export const login = (password) => password === "${code}";`;
    const source = (text: string) => { env.sw.tasks[a.id].envelope!.deliverable = { path: "a.mjs", source: text }; };
    source(login("1"));
    await env.answerAll(c => c.context.pass === "security" ? [{ ...defect("a.mjs"), claim: "Hardcoded password comparison", evidence: "password ===" }] : []);
    source(login("2"));
    const blocking = await reviewChange(env.sw, env.sw.change_review!, undefined, async prompt => {
      if (JSON.parse(prompt.split("# CONTEXT (JSON)\n")[1]).context.pass === "security") throw new InvalidDecision("No JSON");
      return { findings: [], confirmed: [] };
    }, () => {});
    assert.deepEqual(blocking.map(f => f.pass), ["security"]);
    // The fix no longer looks sensitive, but the pass that found the defect still has to check it.
    source('export const enter = (word) => word === "3";');
    assert.deepEqual((await env.review()).open_reviews.map((r: any) => r.pass), ["all", "security"]);
    assert.equal((await env.answerAll(() => [])).blocking_count, 0);
    source('export const enter = (word) => word === "4";');
    assert.deepEqual((await env.review()).open_reviews.map((r: any) => r.pass), ["all"]);
  });

  it("keeps the same reviewers for a whole round, whatever order they answer in", async t => {
    const env = await start(t);
    const a = await env.make("a"), b = await env.make("b");
    const source = (task: { id: string }, path: string, text: string) => { env.sw.tasks[task.id].envelope!.deliverable = { path, source: text }; };
    const long = "\n// line".repeat(1_500);
    source(a, "a.mjs", BUG + long);
    source(b, "b.mjs", "export const one = 1;" + long);
    await env.answerAll(c => c.context.pass === "correctness" ? buggy(c) : []);
    // Both files shrink, but they stay in separate groups.
    source(a, "a.mjs", BUG.replace("-", "+"));
    source(b, "b.mjs", "export const one = 2;");
    const { open_reviews: open } = await env.review();
    assert.deepEqual(open.map((r: any) => r.pass + " " + r.files), ["all a.mjs", "all b.mjs", "correctness a.mjs", "correctness b.mjs"]);
    await env.review({ review_id: open[3].review_id, findings: [{ ...defect("b.mjs"), claim: "one is two", evidence: "one = 2" }] });
    // This clears the finding that kept the pass, while the new one still waits for its second opinion.
    await env.review({ review_id: open[2].review_id, findings: [{ ...defect("a.mjs"), severity: "minor", claim: "add has no test", evidence: "a + b" }] });
    const done = await env.answerAll(() => []);
    assert.deepEqual(done.blocking.map((f: any) => [f.pass, f.file]), [["correctness", "b.mjs"]]);
    assert.equal(done.minor_count, 1, "another reviewer's answer doesn't remove it");
    assert.equal(env.sw.change_review!.parts!.length, 4);
    // The next round needs one reviewer again, once the fix is checked.
    source(b, "b.mjs", "export const one = 1;");
    assert.equal((await env.answerAll(() => [])).blocking_count, 0);
    source(b, "b.mjs", "export const one = 1; // fixed");
    assert.ok((await env.review()).open_reviews.every((r: any) => r.pass === "all"));
  });

  it("doesn't take two defects for one because their claims share common words", () => {
    const claims = ["This call does not handle errors from fetch", "This call does not validate URLs from user input", "The function returns the wrong value when the list is empty", "The function returns the value from another account"];
    assert.equal(distinct(claims.map(claim => ({ ...defect("a.mjs"), claim, pass: "tests", task_id: "t" }) as never)).length, 4);
  });

  it("counts and checks a defect once when several reviewers report it", async t => {
    const env = await start(t);
    const a = await env.make("a");
    await env.review({ passes: ["correctness", "tests"] });
    let opinions = 0;
    const same = (c: any) => [{ ...defect("a.mjs"), claim: c.context.pass === "tests" ? "Function add subtracts the second value instead of adding" : "add subtracts the second value" }];
    const { open_reviews } = await env.review();
    for (const { review_id } of open_reviews) {
      const context = JSON.parse((await env.review({ review_id, reviewer: "x" })).brief.split("# CONTEXT (JSON)\n")[1]);
      await env.review({ review_id, findings: same(context) });
    }
    for (let open; (open = (await env.review()).open_reviews).length;) for (const { review_id } of open) { opinions++; await env.review({ review_id, confirmed: [0] }); }
    const done = await env.review();
    assert.deepEqual([opinions, done.blocking_count, env.sw.change_review!.findings.length], [1, 1, 2]);
    const fix = await env.make("a", { replaces: a.id });
    assert.equal((env.sw.tasks[fix.id].spec.inputs!.untrusted_findings as object[]).length, 1);
  });

  it("shows outside reviewers in the viewer, by name", async t => {
    const env = await start(t);
    await env.make("a");
    const { open_reviews: [, open] } = await env.review({ passes: ["correctness"] });
    assert.equal(processView(env.sw).working.length, 0);
    await env.review({ review_id: open.review_id, reviewer: "Gemini Neon" });
    const view = processView(env.sw);
    assert.deepEqual(view.working.map(w => [w.title, w.doing, w.model]), [["Correctness review", "Reading a.mjs", "Gemini Neon"]]);
    assert.equal(view.stages.find(s => s.id === "change")!.state, "active");
    const restarted = structuredClone(env.sw);
    restarted.events.push({ ...restarted.events.at(-1)!, type: "swarm_recovered", timestamp: new Date(Date.now() + 1000).toISOString() });
    assert.equal(processView(restarted).working.length, 0, "a reviewer from before a restart isn't working");
    await env.review({ review_id: open.review_id, reviewer: "Gemini Neon", findings: [] });
    const after = processView(env.sw).reviewers.find(r => r.pass === "correctness")!;
    assert.deepEqual([after.state, after.model, after.done], ["done", "Gemini Neon", 1]);
  });
});
