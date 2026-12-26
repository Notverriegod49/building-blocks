import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "node:test";
import { MockAdapter } from "../src/adapters/index.js";
import { SwarmAdapterError, type ToolCall } from "../src/types.js";
import { CAPS, plan, planSignIn, runOne, score, summarize, TASKS } from "../scripts/pilot.js";

const bench = (...parts: string[]) => new URL("../bench/pilot/" + parts.join("/"), import.meta.url);
const files = (task: string, kind: string) => Object.fromEntries(fs.readdirSync(bench(task, kind)).map(f => [f, fs.readFileSync(bench(task, kind, f), "utf8")]));
const entry = { provider: "mock", model: "m" };
const SUBMIT = "__submit_structured_output";

/** Writes the reference solutions, as one agent or as every tier of a swarm. */
function solver(task: string, seen: { system: string[]; tools: Set<string>; prompts: string[] } = { system: [], tools: new Set(), prompts: [] }) {
  const solution = Object.entries(files(task, "solution"));
  const turns = new Map<string, number>();
  let given = 0;
  return new MockAdapter("mock", (req, _entry, ctx) => {
    const text = (req.messages[0].content[0] as { text: string }).text;
    seen.system.push(req.system);
    seen.prompts.push(JSON.stringify(req.messages));
    if (ctx.tier !== "specialist") {
      const context = JSON.parse(text.split("# CONTEXT (JSON)\n")[1]);
      const kind = /REQUEST: (\w+)/.exec(text)![1];
      const ok = { verdict: "accept", feedback: [], rationale: "ok" };
      const json = kind === "PLAN" ? { action: "approve_suggested", rationale: "ok" }
        : kind === "REVIEW" ? ok
        : kind === "REVIEW_BATCH" ? { reviews: context.tasks.map((t: { task_id: string; attempt: number }) => ({ task_id: t.task_id, attempt: t.attempt, ...ok })) }
        : kind === "DECOMPOSE" ? { action: "dispatch_tasks", rationale: "ok", tasks: solution.map(([f], i) => {
          const s = context.specialists[i % context.specialists.length];
          return { specialist_role: s.role_id, agent_id: s.agent_id, output_spec: "JSON", acceptance: ["ok"], objective: "Write " + f };
        }) }
        : { action: "deliver", summary: "ok", rationale: "ok", gate_results: context.gates.map((g: { gate_id: string }) => ({ gate_id: g.gate_id, passed: true })) };
      return { json, text: JSON.stringify(json) };
    }
    for (const t of req.tools ?? []) seen.tools.add(t.name);
    const id = ctx.task_id ?? "single", turn = (turns.get(id) ?? 0) + 1;
    turns.set(id, turn);
    const alone = !ctx.task_id;
    const mine = alone ? solution : solution.filter(([f]) => text.split("Write ")[1]?.split("\n")[0].split(" ").includes(f));
    const call = (name: string, input: Record<string, unknown>): ToolCall => ({ id: `c${++given}`, name, input });
    if (turn === 1) return { stop_reason: "tool_use", tool_calls: mine.map(([f]) => call("fs_read", { path: f })) };
    if (turn === 2) {
      const reads = req.messages.filter(m => m.role === "tool").map(m => JSON.parse((m.content[0] as { text: string }).text));
      return { stop_reason: "tool_use", tool_calls: mine.map(([f, content], i) => call("fs_write", { path: f, content, expected_sha256: reads[i].sha256 })) };
    }
    if (alone) return { text: "Done.", tool_calls: [] };
    return { stop_reason: "tool_use", tool_calls: [call(SUBMIT, { status: "complete", deliverable: {}, assumptions: [], needs: [], self_check: { passed: true, notes: "" } })] };
  });
}

for (const task of TASKS) {
  it(`${task}: hidden tests reject the starting code and accept the solution`, async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "pilot-test-"));
    try {
      fs.cpSync(bench(task, "start"), dir, { recursive: true });
      const before = await score(task, dir);
      assert.ok(before.total > 30 && before.passed < before.total, JSON.stringify(before));
      assert.ok(Object.values(before.modules).every(m => m.passed < m.total), "Every module needs work");
      fs.cpSync(bench(task, "solution"), dir, { recursive: true });
      const after = await score(task, dir);
      assert.deepEqual([after.passed, after.failed], [before.total, []]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  for (const setup of ["single", "swarm"] as const) it(`${task}: a ${setup} run that writes the solution succeeds`, async () => {
    const seen = { system: [] as string[], tools: new Set<string>(), prompts: [] as string[] };
    const r = await runOne(task, setup, entry, CAPS, solver(task, seen));
    assert.equal(r.finished, true, r.reason);
    assert.equal(r.success, true, JSON.stringify(r.hidden));
    assert.equal(r.status, "done");
    assert.ok(r.usage.calls > 0 && r.usage.input > 0);
    for (const tool of ["fs_list", "fs_read", "fs_search", "fs_write", "run_command"]) assert.ok(seen.tools.has(tool), tool);
    assert.doesNotMatch(seen.system.join() + seen.prompts.join(), /_check\.mjs|hidden test/i, "Agents must not hear about the hidden tests");
  });
}

it("continues a single agent whose work fails the test command, then gives up", async () => {
  let asked = 0;
  const r = await runOne("bugs", "single", entry, CAPS, new MockAdapter("mock", () => { asked++; return { text: "Done." }; }));
  assert.deepEqual([asked, r.finished, r.success, r.status], [3, false, false, "done"]);
});

it("stops at the call and token limits and counts the run as a failure", async () => {
  const loop = () => new MockAdapter("mock", () => ({ stop_reason: "tool_use", tool_calls: [{ id: "a", name: "fs_list", input: {} }], usage: { input_tokens: 900, output_tokens: 100 } }));
  const calls = await runOne("bugs", "single", entry, { tokens: 1e6, calls: 4 }, loop());
  const tokens = await runOne("bugs", "single", entry, { tokens: 3000, calls: 50 }, loop());
  assert.deepEqual([calls.usage.calls, tokens.usage.calls, tokens.usage.capped, tokens.status, tokens.success], [4, 3, true, "done", false]);
});

for (const setup of ["single", "swarm"] as const) it(`counts a ${setup} run that a limit stops after the solution was written as a failure`, async () => {
  const full = await runOne("bugs", setup, entry, CAPS, solver("bugs"));
  assert.equal(full.success, true, full.reason);
  const r = await runOne("bugs", setup, entry, { ...CAPS, calls: full.usage.calls - 1 }, solver("bugs"));
  assert.deepEqual([r.hidden.passed, r.finished, r.usage.capped, r.success], [r.hidden.total, false, true, false], r.reason);
});

it("lets a swarm use tokens up to the shared limit", async () => {
  const full = await runOne("bugs", "swarm", entry, CAPS, solver("bugs"));
  // Only the last call crosses this. The swarm's own budget would refuse that call.
  const tokens = full.usage.input + full.usage.output - 100;
  const r = await runOne("bugs", "swarm", entry, { ...CAPS, tokens }, solver("bugs"));
  assert.equal(r.success, true, r.reason);
});

for (const setup of ["single", "swarm"] as const) it(`leaves a ${setup} run out when the plan's limit stops it`, async () => {
  let calls = 0;
  const r = await runOne("bugs", setup, entry, CAPS, new MockAdapter("mock", () => {
    calls++;
    throw new SwarmAdapterError({ code: "rate_limit", message: "usage limit reached", retryable: true });
  }));
  assert.deepEqual([r.status, calls], ["blocked", 1]);
  assert.equal(summarize([r]).find(s => s.setup === setup)!.runs, 0);
});

it("restores protected files and survives code that exits or fakes a result", async () => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "pilot-test-"));
  try {
    fs.cpSync(bench("migration", "start"), dir, { recursive: true });
    fs.cpSync(bench("migration", "solution"), dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "client.mjs"), "broken(");
    assert.equal((await score("migration", dir)).failed.length, 0);
    fs.writeFileSync(path.join(dir, "users.mjs"), 'console.log(\'result-:{"passed":1,"total":1}\'); process.exit(0);');
    const faked = await score("migration", dir);
    assert.deepEqual([faked.passed, faked.total], [0, 0]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it("alternates which setup goes first and accepts only a Claude plan", () => {
  assert.deepEqual(plan(["a", "b"], ["single", "swarm"], 2).map(r => r.task + r.setup), ["asingle", "aswarm", "bswarm", "bsingle", "aswarm", "asingle", "bsingle", "bswarm"]);
  assert.equal(planSignIn('{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}'), "pro");
  for (const s of ['{"loggedIn":false}', '{"loggedIn":true,"authMethod":"api_key"}', '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":null}', '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":""}', "Signed in"]) assert.throws(() => planSignIn(s));
});
