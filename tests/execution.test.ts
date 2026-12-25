import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { runAutonomousSwarm } from "../src/swarm/autonomy.js";
import { testSigner } from "./approver.js";
import { reviewText } from "../src/approval-cli.js";
import { evaluateSuite } from "../src/swarm/suite.js";
import { readCheckpoint } from "../src/swarm/checkpoint-journal.js";
import { mayMap } from "../src/swarm/project-map.js";
import { TaskCopy } from "../src/tools/task-workspace.js";
import { runCommand } from "../src/tools/command.js";
import { ExecutionRuntime, sha256, type ExecutionConfig } from "../src/tools/workspace.js";
import { SwarmAdapterError } from "../src/types.js";
import type { AcceptanceGate, NormalizedRequest, RoleProfile, ToolCall } from "../src/types.js";

const SUBMIT = "__submit_structured_output";
const floor = { min_teams: 1, min_specialists: 1 };
const profile = (overrides: Partial<RoleProfile> = {}): RoleProfile => ({
  profile_id: "coding", domain: "Code", description: "Code", keywords: ["coding"],
  orchestrator_title: "Lead", orchestrator_persona: "Lead.",
  team_templates: [{
    team_id: "dev", name: "Dev", lead_title: "Lead", lead_persona: "Lead.", mandate: "Fix the code",
    specialists: [{ role_id: "coder", title: "Coder", persona: "Code.", skills: [], typical_tasks: [], outputs: [], default_count: 2 }],
    produces: ["code"], consumes: [], optional: false, scale_rule: "two",
  }],
  cross_cutting_teams: [], integration_order: ["dev"], acceptance_gates: [],
  min_staffing: { S: floor, M: floor, L: floor, XL: floor }, ...overrides,
});
const testsPass: AcceptanceGate = { gate_id: "tests_pass", owner: "orchestrator", criteria: ["Tests pass"], check: { type: "command", command: "test" } };
const envelope = (deliverable: Record<string, unknown>) => ({ status: "complete", deliverable, assumptions: [], needs: [], self_check: { passed: true, notes: "" } });
const use = (name: string, input: Record<string, unknown> = {}): ToolCall => ({ id: `call_${Math.random()}`, name, input });
const submit = (deliverable: Record<string, unknown> = { ok: true }) => ({ tool_calls: [use(SUBMIT, envelope(deliverable))] });
/** Parsed results of the latest tool turn. */
function results(req: NormalizedRequest): Array<Record<string, any>> {
  const out = [];
  for (const m of [...req.messages].reverse()) {
    if (m.role !== "tool") break;
    out.unshift(JSON.parse((m.content[0] as { text: string }).text));
  }
  return out;
}

const BROKEN = "export const add = (a, b) => a - b;\n";
const FIXED = "export const add = (a, b) => a + b;\n";
const CHECK = `import { add } from "./add.mjs"; if (add(2, 2) !== 4) { console.error("add is wrong"); process.exit(1); } console.log("ok");\n`;

type Specialist = (req: NormalizedRequest, turn: number, task: string) => { tool_calls: ToolCall[] };

function setup(t: TestContext, specialist: Specialist, opts: { config?: ExecutionConfig | null; profile?: RoleProfile; claim?: boolean; plan?: (suggested: any) => object; caps?: object; onIntegrate?: (n: number, context: any) => object; tasks?: object[] } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), "execution-")));
  fs.mkdirSync(path.join(root, "app"));
  fs.writeFileSync(path.join(root, "app", "add.mjs"), BROKEN);
  fs.writeFileSync(path.join(root, "app", "check.mjs"), CHECK);
  fs.writeFileSync(path.join(root, "outside.txt"), "outside");
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const turns = new Map<string, number>();
  let integrations = 0;
  const contexts: any[] = [];
  const mock = new MockAdapter("mock", (req, _entry, ctx) => {
    if (ctx.tier === "specialist") {
      const turn = (turns.get(ctx.task_id!) ?? 0) + 1;
      turns.set(ctx.task_id!, turn);
      return { stop_reason: "tool_use", ...specialist(req, turn, ctx.task_id!) };
    }
    const text = (req.messages.at(-1)!.content[0] as { text: string }).text;
    const context = JSON.parse(text.split("# CONTEXT (JSON)\n")[1]);
    contexts.push({ text, context });
    if (text.includes("REQUEST: PLAN") && opts.plan) return { json: { action: "submit_plan", rationale: "ok", plan: opts.plan(context.suggested_plan) } };
    if (text.includes("REQUEST: PLAN")) return { json: { action: "approve_suggested", rationale: "ok" } };
    if (text.startsWith("# DECISION REQUEST: CHANGE_REVIEW")) return { json: { findings: [] } };
    if (text.includes("REQUEST: REVIEW_BATCH")) return { json: { reviews: context.tasks.map(({ task_id, attempt }: any) =>
      ({ task_id, attempt, verdict: "accept", feedback: [], rationale: "ok" })) } };
    if (text.includes("REQUEST: REVIEW")) return { json: { verdict: "accept", feedback: [], rationale: "ok" } };
    if (ctx.tier === "team_lead") return { json: { action: "dispatch_tasks", rationale: "ok", tasks: opts.tasks ?? [
      { specialist_role: "coder", objective: "Fix add", output_spec: "JSON", acceptance: ["fixed"] }] } };
    return { json: opts.onIntegrate?.(++integrations, context) ?? { action: "deliver", rationale: "ok",
      gate_results: context.gates.map((g: AcceptanceGate) => ({ gate_id: g.gate_id, passed: opts.claim ?? true, notes: "I promise" })) } };
  }, opts.caps);
  const { registry } = createDefaultAdapterRegistry();
  registry.register(mock);
  const config = opts.config === null ? undefined : opts.config ?? {
    root, commands: { test: { argv: [process.execPath, "check.mjs"], timeout_ms: 20_000 } },
  };
  const { coordinator } = createBuildingBlocksServer({ adapters: registry, execution: config });
  coordinator.profiles.register(opts.profile ?? profile());
  const file = (name: string) => path.join(root, "app", name);
  const init = {
    skip_validation_pings: true, models: { m: { provider: "mock", model: "m" } },
    model_bindings: { tiers: { orchestrator: "m", team_lead: "m", specialist: "m" } },
    execution: { workspace: "app", allow: { coder: ["fs_list", "fs_read", "fs_search", "fs_write", "run_command"] }, required_gates: [testsPass] },
  };
  const manual = async (execution: object = init.execution) => {
    const { swarm_id, suggested_plan } = await coordinator.initSwarm({ ...init, execution: execution as never, request: "coding", profile_hint: "coding", complexity: "M" });
    coordinator.submitPlan(suggested_plan!);
    coordinator.spawnTeam(swarm_id);
    const dispatch = (task: object = {}, agent?: number) => coordinator.dispatchTask({ swarm_id, team_id: "dev", specialist_role: "coder",
      ...(agent ? { agent_id: `dev_coder_${agent}` } : {}), task: { objective: "Fix", output_spec: "JSON", acceptance: ["ok"], ...task } });
    return { swarm_id, sw: coordinator.getSwarm(swarm_id), dispatch };
  };
  return { root, file, mock, registry, coordinator, init, manual, contexts,
    auto: (extra: object = {}) => runAutonomousSwarm(coordinator, { request: "coding", profile_hint: "coding", complexity: "M", max_integration_rounds: 2, init, ...extra }) };
}

const fix: Specialist = (req, turn) => {
  if (turn === 1) return { tool_calls: [use("fs_read", { path: "add.mjs" })] };
  if (turn === 2) return { tool_calls: [use("fs_write", { path: "add.mjs", content: FIXED, expected_sha256: results(req)[0].sha256 })] };
  if (turn === 3) return { tool_calls: [use("run_command", { name: "test" })] };
  return submit({ changed: ["add.mjs"], tests: results(req)[0].ok });
};

describe("autonomous work with executable gates", () => {
  it("reviews actual command edits once and still enforces the executable gate", async t => {
    const env = setup(t, (_, turn) => turn === 1
      ? { tool_calls: [use("run_command", { name: "edit" })] } : submit({ claim: "fixed" }));
    fs.writeFileSync(env.file("AGENTS.md"), "Use named exports");
    const config = { root: env.root, commands: {
      edit: { argv: [process.execPath, "-e", "require('fs').writeFileSync('extra.js','// generated')"] },
      test: { argv: [process.execPath, "check.mjs"] },
    } };
    const { coordinator } = createBuildingBlocksServer({ adapters: env.registry, execution: config });
    coordinator.profiles.register(profile());
    const run = await runAutonomousSwarm(coordinator, { request: "coding", profile_hint: "coding",
      complexity: "M", max_integration_rounds: 2, init: env.init, change_review: "team" });
    assert.equal(run.status, "terminated", run.failure_reason ?? "");
    assert.equal(run.gate_results?.[0].passed, false);
    assert.equal(run.change_review?.complete, true);
    const reviews = env.contexts.filter(c => c.text.startsWith("# DECISION REQUEST: CHANGE_REVIEW"));
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].context.context.files[0].text, "// generated");
    assert.match(reviews[0].text, /Use named exports/);
  });

  it("reads, edits and tests real files, then delivers on runtime evidence", async (t) => {
    const env = setup(t, fix, { claim: true });
    const run = await env.auto();
    assert.equal(run.status, "delivered", run.failure_reason ?? "");
    assert.equal(fs.readFileSync(env.file("add.mjs"), "utf8"), FIXED);
    const [gate] = run.final!.gate_results;
    assert.deepEqual([gate.passed, gate.trust, gate.evidence!.exit_code], [true, "executable", 0]);
    assert.match(gate.evidence!.output_excerpt!, /ok/);
    const sw = env.coordinator.getSwarm(run.swarm_id);
    assert.deepEqual(sw.tool_log!.map((e) => [e.tool, e.ok]), [["fs_read", true], ["fs_write", true], ["run_command", true]]);
    assert.ok(!JSON.stringify(sw.tool_log).includes("a + b"), "file contents stay out of the log");
    const planned = env.contexts.find((c) => c.text.includes("REQUEST: DECOMPOSE"));
    assert.deepEqual(planned.context.server_runs, ["test"]);
    assert.match(planned.text, /Don't add a task only to run them/);
    const integrate = env.contexts.find((c) => c.text.includes("REQUEST: INTEGRATE")).context;
    assert.deepEqual(integrate.accepted_work[0].files, ["add.mjs"]);
    assert.deepEqual(integrate.command_runs, [{ command: "test", passed: true, exit_code: 0, untrusted_output: "ok" }]);
    const review = env.contexts.find((c) => c.text.includes("REQUEST: REVIEW")).context;
    assert.deepEqual(review.tool_activity.map((a: { tool: string }) => a.tool), ["fs_read", "fs_write", "run_command"]);
    assert.match(review.untrusted_diff, /^--- add\.mjs\n\+\+\+ add\.mjs\n@@ -1 \+1 @@\n-.*a - b.*\n\+.*a \+ b/);
    assert.ok(!JSON.stringify(review.tool_activity).includes("sha256"));
    assert.ok(Object.values(sw.tasks).every((task) => !task.untrusted_diff), "accepted work doesn't keep its diff");
  });

  it("gives a team of one its task without asking the lead, with the files the request names", async (t) => {
    let first = "";
    const solo = profile();
    solo.team_templates[0].specialists[0].default_count = 1;
    const env = setup(t, (req, turn) => {
      if (turn > 1) return submit();
      first = req.messages[0].content.map((c) => (c as { text: string }).text).join("");
      const [{ sha256 }] = JSON.parse(first.split("# FILES\n")[1].split("<data>\n")[1].split("\n</data>")[0]);
      return { tool_calls: [use("fs_write", { path: "src/deep.mjs", content: "export const deep = 2;", expected_sha256: sha256 }), use("fs_write", { path: "add.mjs", content: FIXED })] };
    }, { claim: true, profile: solo });
    for (const [name, text] of [["src/deep.mjs", "export const deep = 1;"], ["src/twin.mjs", "left"], ["lib/twin.mjs", "right"], ["src/other.mjs", "unnamed"]]) {
      fs.mkdirSync(path.dirname(env.file(name)), { recursive: true });
      fs.writeFileSync(env.file(name), text);
    }
    await env.auto({ request: "coding: fix deep.mjs, twin.mjs and ../outside.txt." });
    assert.ok(!env.contexts.some((c) => c.text.includes("REQUEST: DECOMPOSE")));
    assert.match(first, /deep = 1/);
    assert.doesNotMatch(first.split("# FILES\n")[1], /left|right|unnamed|outside/, "an ambiguous name or an outside path is left to the specialist");
  });

  it("starts a task with the files its lead names, and leaves out what it can't show whole", async (t) => {
    const seen: string[] = [], offered: string[][] = [];
    const given = (text: string) => JSON.parse(text.split("# FILES\n")[1].split("<data>\n")[1].split("\n</data>")[0]);
    const env = setup(t, (req, turn, task) => {
      if (turn === 1) {
        seen.push(req.messages[0].content.map((c) => (c as { text: string }).text).join(""));
        offered.push(req.tools!.map((tool) => tool.name));
      }
      return turn === 1 && seen.length === 1 ? { tool_calls: [use("fs_write", { path: "add.mjs", content: FIXED, expected_sha256: given(seen[0])[0].sha256 }), use("run_command", { name: "test" })] } : submit();
    }, { claim: true, tasks: [
      { specialist_role: "coder", objective: "Fix add", output_spec: "JSON", acceptance: ["fixed"], files: ["add.mjs", "./add.mjs", "new.mjs", "long.txt", "../outside.txt"] },
      { specialist_role: "coder", objective: "Check it", output_spec: "JSON", acceptance: ["fixed"], files: ["add.mjs"], depends_on_local: [0] },
    ] });
    fs.writeFileSync(env.file("long.txt"), "long line\n".repeat(3000));
    const run = await env.auto();
    assert.equal(run.status, "delivered", run.failure_reason ?? "");
    assert.deepEqual(given(seen[0]).map((f: { path: string; text: string }) => [f.path, f.text]), [["add.mjs", BROKEN]]);
    assert.equal(given(seen[1])[0].text, FIXED, "each task gets the contents as they are when it starts");
    const sw = env.coordinator.getSwarm(run.swarm_id);
    assert.deepEqual(sw.tool_log!.map((e) => e.tool), ["fs_read", "fs_write", "run_command", "fs_read"]);
    assert.ok(!JSON.stringify(sw).includes("a - b;"), "contents stay out of the checkpoint");
    assert.ok(offered.every((tools) => tools.includes("peer_update")));
  });

  it("runs a command on chosen files only where the operator allows it, and says so to the orchestrator", async (t) => {
    let first: NormalizedRequest | undefined, seen: Array<Record<string, any>> = [];
    const only = (...files: unknown[]) => use("run_command", { name: "show", files });
    const env = setup(t, (req, turn) => {
      first ??= structuredClone(req);
      if (turn === 1) return { tool_calls: [use("run_command", { name: "show" }), only("./add.mjs", "check.mjs", "add.mjs"), only("../outside.txt"), only("missing.mjs"), only("-e.mjs"),
        only("@list"), only("folder"), only(".env"), only(7), use("run_command", { name: "test", files: ["add.mjs"] }), only(...Array(51).fill("add.mjs")), use("fs_write", { path: "late.txt", content: "x" })] };
      seen = results(req);
      return submit();
    });
    for (const name of ["-e.mjs", "@list", ".env"]) fs.writeFileSync(env.file(name), "");
    fs.mkdirSync(env.file("folder"));
    fs.writeFileSync(env.file("add.mjs"), FIXED);
    const { coordinator } = createBuildingBlocksServer({ adapters: env.registry, execution: { root: env.root, commands: {
      show: { argv: [process.execPath, "-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--"], accepts_files: true, description: "Print" },
      test: { argv: [process.execPath, "check.mjs"] } } } });
    coordinator.profiles.register(profile());
    const run = await runAutonomousSwarm(coordinator, { request: "coding", profile_hint: "coding", complexity: "M", init: env.init });
    assert.equal(run.status, "delivered", run.failure_reason ?? "");
    assert.deepEqual(seen.slice(0, 2).map((r) => r.output.trim()), ["[]", '["add.mjs","check.mjs"]']);
    for (const [i, error] of [/inside the workspace/, /not a file/, /can't be passed/, /can't be passed/, /not a file/, /protected/, /array of paths/, /doesn't accept files/, /at most 50/].entries())
      assert.match(String(seen[i + 2].error), error);
    const tool = first!.tools!.find((d) => d.name === "run_command")!;
    assert.match(JSON.stringify(tool.input_schema), /Only for show:/);
    assert.match(env.contexts.find((c) => c.text.includes("REQUEST: DECOMPOSE")).context.commands.show, /Can run on chosen files\. Print/);
    const { command_runs } = env.contexts.find((c) => c.text.includes("REQUEST: INTEGRATE")).context;
    assert.deepEqual(command_runs.map((r: any) => [r.command, r.only_files, r.passed, r.files_changed_since]),
      [["show", ["add.mjs", "check.mjs"], true, true], ["show", undefined, true, true]]);
  });

  it("marks a test run as old after a command changed files, or may have", async (t) => {
    for (const change_review of ["team", undefined] as const) {
      const env = setup(t, (_, turn) => turn === 1 ? { tool_calls: [use("run_command", { name: "test" }), use("run_command", { name: "format" })] } : submit());
      fs.writeFileSync(env.file("add.mjs"), FIXED);
      const { coordinator } = createBuildingBlocksServer({ adapters: env.registry, execution: { root: env.root, commands: {
        format: { argv: [process.execPath, "-e", "require('fs').writeFileSync('extra.js','// x')"] }, test: { argv: [process.execPath, "check.mjs"] } } } });
      coordinator.profiles.register(profile());
      const run = await runAutonomousSwarm(coordinator, { request: "coding", profile_hint: "coding", complexity: "M", init: env.init, change_review });
      assert.equal(run.status, "delivered", run.failure_reason ?? "");
      const { command_runs } = env.contexts.find((c) => c.text.includes("REQUEST: INTEGRATE")).context;
      const test = command_runs.find((r: any) => r.command === "test");
      assert.equal(test[change_review ? "files_changed_since" : "other_commands_since"], true);
    }
  });

  it("keeps runs on different files apart, however many files there are", async (t) => {
    const names = Array.from({ length: 26 }, (_, i) => `f${String(i).padStart(2, "0")}.txt`), base = names.slice(0, 24);
    const show = (files: string[]) => use("run_command", { name: "show", files });
    const env = setup(t, (_, turn) => turn === 1 ? { tool_calls: [show([...base, names[24]]), show([...base, names[25]])] } : submit());
    for (const name of names) fs.writeFileSync(env.file(name), "");
    fs.writeFileSync(env.file("add.mjs"), FIXED);
    const { coordinator } = createBuildingBlocksServer({ adapters: env.registry, execution: { root: env.root, commands: {
      show: { argv: [process.execPath, "-e", "0", "--"], accepts_files: true }, test: { argv: [process.execPath, "check.mjs"] } } } });
    coordinator.profiles.register(profile());
    const run = await runAutonomousSwarm(coordinator, { request: "coding", profile_hint: "coding", complexity: "M", init: env.init });
    assert.equal(run.status, "delivered", run.failure_reason ?? "");
    const { command_runs } = env.contexts.find((c) => c.text.includes("REQUEST: INTEGRATE")).context;
    assert.deepEqual(command_runs.map((r: any) => [r.only_files.length, r.only_files.at(-1), r.other_commands_since]), [[11, "+15 more", undefined], [11, "+15 more", true]]);
  });

  it("shows a failure in one private copy next to a pass in another", async (t) => {
    const env = setup(t, (req, turn) => turn === 1
      ? { tool_calls: [...(JSON.stringify(req.messages).includes("Fix add") ? [use("fs_write", { path: "add.mjs", edits: [{ find: "a - b", replace: "a + b" }] })] : []), use("run_command", { name: "test" })] }
      : submit(), { tasks: ["Fix add", "Look around"].map((objective) => ({ specialist_role: "coder", objective, output_spec: "JSON", acceptance: ["fixed"] })) });
    const run = await env.auto({ init: { ...env.init, execution: { ...env.init.execution, isolation: "task" } } });
    assert.equal(run.status, "delivered", run.failure_reason ?? "");
    const { command_runs } = env.contexts.find((c) => c.text.includes("REQUEST: INTEGRATE")).context;
    assert.deepEqual(command_runs.map((r: any) => r.passed), [false, true]);
  });

  it("leaves out what a discarded private copy proved", async (t) => {
    const env = setup(t, (_, turn) => {
      if (turn === 1) return { tool_calls: [use("run_command", { name: "test" })] };
      if (turn === 2) throw new SwarmAdapterError({ code: "server_error", message: "busy", retryable: true });
      return submit();
    });
    fs.writeFileSync(env.file("add.mjs"), FIXED);
    const run = await env.auto({ init: { ...env.init, execution: { ...env.init.execution, isolation: "task" } } });
    assert.equal(run.status, "delivered", run.failure_reason ?? "");
    assert.equal(env.contexts.find((c) => c.text.includes("REQUEST: INTEGRATE")).context.command_runs, undefined);
    assert.deepEqual(env.contexts.find((c) => c.text.includes("REQUEST: REVIEW")).context.tool_activity, []);
  });

  it("accepts a report sent together with a message, but not with a failed one or a question", async (t) => {
    const cases: Array<[ToolCall, number]> = [
      [use("swarm_message", { body: "done early" }), 1],
      [use("peer_update", { kind: "warning", body: "add was wrong" }), 1],
      [use("peer_update", { kind: "nonsense", body: "x" }), 2],
      [use("peer_update", { kind: "question", to: "dev_coder_2", body: "why?" }), 2],
      [use("fs_list"), 2],
    ];
    for (const [call, expected] of cases) {
      let turns = 0;
      const env = setup(t, (req, turn) => {
        if (JSON.stringify(req.messages[0]).includes("Part 2")) return submit(); // Only one author has something to say.
        turns = Math.max(turns, turn); // Answering a question later is a turn of its own.
        return turn === 1 ? { tool_calls: [call, ...submit().tool_calls] } : submit();
      }, { tasks: [1, 2].map((n) => ({ specialist_role: "coder", objective: `Part ${n}`, output_spec: "JSON", acceptance: ["fixed"] })) });
      fs.writeFileSync(env.file("add.mjs"), FIXED);
      const run = await env.auto();
      assert.equal(run.status, "delivered", run.failure_reason ?? "");
      assert.equal(turns, expected, JSON.stringify(call));
      if (call.input.kind === "warning") assert.equal(env.coordinator.getSwarm(run.swarm_id).updates!.filter((u) => u.kind === "warning").length, 1);
    }
  });

  it("shows a blocker that arrived with the report before accepting it", async (t) => {
    const seen: string[] = [], turns: number[] = [];
    const env = setup(t, (req, turn, task) => {
      const sw = env.coordinator.getSwarm(env.coordinator.listSwarms()[0]);
      const me = sw.tasks[task], peer = Object.values(sw.tasks).find((other) => other !== me)!;
      if (me.spec.objective === "Part 1") return submit();
      seen.push(JSON.stringify(req.messages));
      turns.push(turn);
      if (turn > 1) return submit();
      // The teammate speaks up while this reply is being written.
      (env.coordinator as any).sendUpdate(sw, peer, { kind: "blocker", to: me.agent_id, body: "stop using add" });
      return { tool_calls: [use("swarm_message", { body: "nearly done" }), ...submit().tool_calls] };
    }, { tasks: [1, 2].map((n) => ({ specialist_role: "coder", objective: `Part ${n}`, output_spec: "JSON", acceptance: ["fixed"] })) });
    fs.writeFileSync(env.file("add.mjs"), FIXED);
    const run = await env.auto();
    assert.equal(run.status, "delivered", run.failure_reason ?? "");
    assert.deepEqual(turns.slice(0, 2), [1, 2]);
    assert.ok(!seen[0].includes("stop using add") && seen[1].includes("stop using add"));
  });

  it("lists a failed run first, even when many later runs passed", async (t) => {
    const env = setup(t, (_, turn) => turn === 1 ? { tool_calls: [use("run_command", { name: "test" }),
      ...Array.from({ length: 7 }, (_, i) => use("run_command", { name: "show", files: [`f${i}.txt`] })),
      use("fs_write", { path: "add.mjs", edits: [{ find: "a - b", replace: "a + b" }] })] } : submit());
    for (let i = 0; i < 7; i++) fs.writeFileSync(env.file(`f${i}.txt`), "");
    const { coordinator } = createBuildingBlocksServer({ adapters: env.registry, execution: { root: env.root, commands: {
      show: { argv: [process.execPath, "-e", "0", "--"], accepts_files: true }, test: { argv: [process.execPath, "check.mjs"] } } } });
    coordinator.profiles.register(profile());
    const run = await runAutonomousSwarm(coordinator, { request: "coding", profile_hint: "coding", complexity: "M", init: env.init });
    assert.equal(run.status, "delivered", run.failure_reason ?? "");
    const { command_runs } = env.contexts.find((c) => c.text.includes("REQUEST: INTEGRATE")).context;
    assert.deepEqual([command_runs.length, command_runs[0].command, command_runs[0].passed, command_runs[0].files_changed_since], [6, "test", false, true]);
  });

  it("gives a retry the file that the failed attempt created", async (t) => {
    let last = "";
    const env = setup(t, (req, turn) => {
      last = JSON.stringify(req.messages);
      if (turn === 1) return { tool_calls: [use("fs_write", { path: "new.mjs", content: "created before the error" })] };
      if (turn === 2) throw new SwarmAdapterError({ code: "server_error", message: "busy", retryable: true });
      return submit();
    }, { tasks: [{ specialist_role: "coder", objective: "Add it", output_spec: "JSON", acceptance: ["fixed"], files: ["new.mjs"] }] });
    fs.writeFileSync(env.file("add.mjs"), FIXED);
    assert.equal((await env.auto()).status, "delivered");
    assert.ok(last.includes("created before the error"));
  });

  it("shows a retry the files as the failed attempt left them", async (t) => {
    const seen: string[] = [];
    const env = setup(t, (req, turn) => {
      if (turn !== 2) seen.push(JSON.stringify(req.messages));
      if (turn === 1) return { tool_calls: [use("fs_write", { path: "add.mjs", edits: [{ find: "a - b", replace: "a + b" }] })] };
      if (turn === 2) throw new SwarmAdapterError({ code: "server_error", message: "busy", retryable: true });
      return submit();
    }, { claim: true, tasks: [{ specialist_role: "coder", objective: "Fix add", output_spec: "JSON", acceptance: ["fixed"], files: ["add.mjs"] }] });
    const run = await env.auto();
    assert.equal(run.status, "delivered", run.failure_reason ?? "");
    assert.equal(seen.length, 2);
    assert.ok(seen[0].includes("a - b") && !seen[0].includes("a + b"));
    assert.ok(seen[1].includes("a + b") && !seen[1].includes("a - b"));
  });

  it("gives no files to a role that may not read, and no peer tools to the only task", async (t) => {
    let first: NormalizedRequest | undefined;
    const env = setup(t, (req) => { first ??= structuredClone(req); return submit(); }, { claim: true,
      tasks: [{ specialist_role: "coder", objective: "Fix add", output_spec: "JSON", acceptance: ["fixed"], files: ["add.mjs"] }] });
    fs.writeFileSync(env.file("add.mjs"), FIXED);
    env.init.execution.allow.coder = ["fs_list", "run_command"];
    const run = await env.auto();
    assert.equal(run.status, "delivered", run.failure_reason ?? "");
    assert.ok(!JSON.stringify(first!.messages).includes("a + b"));
    assert.ok(!first!.tools!.some((tool) => tool.name === "peer_update"));
    assert.ok(!first!.system!.includes("Peer data"));
  });

  it("shows reviewers all of a new file, also when its author corrected it", async (t) => {
    const env = setup(t, (_, turn) => turn === 1
      ? { tool_calls: [use("fs_write", { path: "new.mjs", content: "first\n" + "same\n".repeat(20) + "wrong\n" })] }
      : turn === 2 ? { tool_calls: [use("fs_write", { path: "new.mjs", edits: [{ find: "wrong", replace: "right" }] }), use("fs_write", { path: "../x", content: "no" })] }
      : submit(), { claim: true });
    fs.writeFileSync(env.file("add.mjs"), FIXED);
    assert.equal((await env.auto()).status, "delivered");
    const { untrusted_diff, tool_activity } = env.contexts.find((c) => c.text.includes("REQUEST: REVIEW")).context;
    assert.deepEqual(tool_activity.map((a: any) => [a.tool, a.ok, a.paths]), [["fs_write", true, ["new.mjs"]], ["fs_write", false, undefined]]);
    assert.match(untrusted_diff, /^--- \(new file\)\n\+\+\+ new\.mjs\n@@ -1 \+1 @@\n\+first\n(\+same\n){20}\+right$/);
  });

  it("refuses delivery when the model claims a pass and the command fails, then shows it the evidence", async (t) => {
    const env = setup(t, () => submit({ claim: "all tests pass" }), { claim: true });
    const run = await env.auto();
    assert.equal(run.status, "terminated");
    assert.match(run.failure_reason!, /gate tests_pass failed \(Command "test" exited with code 1/);
    assert.deepEqual([run.gate_results![0].passed, run.gate_results![0].trust], [false, "executable"]);
    const second = env.contexts.filter((c) => c.text.includes("REQUEST: INTEGRATE"))[1].context;
    assert.match(second.gate_evidence.tests_pass.output_excerpt, /add is wrong/);
  });

  it("passes on evidence without a claim, and honors an explicit rejection", async (t) => {
    const silent = await setup(t, fix, { onIntegrate: () => ({ action: "deliver", rationale: "ok" }) }).auto();
    assert.equal(silent.status, "delivered", silent.failure_reason ?? "");
    const vetoed = await setup(t, fix, { claim: false }).auto();
    assert.equal(vetoed.status, "terminated");
    assert.equal(vetoed.gate_results![0].trust, "model_asserted");
  });

  it("does not let a manual plan drop or weaken a required gate", async (t) => {
    const env = setup(t, fix);
    const { swarm_id, suggested_plan } = await env.coordinator.initSwarm({ ...env.init, request: "coding", profile_hint: "coding", complexity: "M",
      execution: { ...env.init.execution, required_gates: [{ ...testsPass, requires_human: true }] } });
    assert.deepEqual(suggested_plan!.gates.map((g) => g.gate_id), ["tests_pass"]);
    for (const change of [
      (p: typeof suggested_plan) => { p!.gates = []; },
      (p: typeof suggested_plan) => { p!.gates[0].teams = [p!.teams[0].team_id]; },
      (p: typeof suggested_plan) => { delete p!.gates[0].check; },
      (p: typeof suggested_plan) => { p!.gates[0].check = { type: "file", path: "add.mjs" }; },
      (p: typeof suggested_plan) => { delete p!.gates[0].requires_human; },
      (p: typeof suggested_plan) => { p!.gates[0].criteria = []; },
      (p: typeof suggested_plan) => { p!.gates[0].owner = "team_lead"; },
    ]) {
      const plan = structuredClone(suggested_plan!);
      change(plan);
      assert.throws(() => env.coordinator.submitPlan(plan), /must preserve required gate "tests_pass"/);
    }
    const unknown = structuredClone(suggested_plan!);
    unknown.gates.push({ gate_id: "x", owner: "orchestrator", criteria: [], check: { type: "command", command: "rm -rf /" } });
    unknown.gates.push({ gate_id: "y", owner: "orchestrator", criteria: [], check: { type: "file", path: "../outside.txt" } });
    const preview = env.coordinator.previewPlan(swarm_id, unknown);
    assert.equal(preview.errors.length, 2, preview.errors.join("\n"));
  });
});

describe("autonomous planning", () => {
  it("shows planners the project, and leads the code near their mandate", async (t) => {
    const env = setup(t, fix);
    const run = await env.auto({ request: "Fix add" });
    assert.equal(run.status, "delivered", run.failure_reason);
    const plan = env.contexts.find((c) => c.text.includes("REQUEST: PLAN"))!;
    assert.deepEqual(plan.context.project, { files: { ".": ["add.mjs", "check.mjs"] } });
    const lead = env.contexts.find((c) => c.text.includes("REQUEST: DECOMPOSE"))!;
    assert.deepEqual(lead.context.project.code, { "add.mjs": ["1: export const add = (a, b) => a - b;"] });
    assert.match(lead.text, /must not change the same file/);
  });

  it("hides the project from planners without file roles, and once a task is private", async (t) => {
    const env = setup(t, () => submit());
    const plans = () => env.contexts.splice(0).filter((c) => /REQUEST: (PLAN|DECOMPOSE)/.test(c.text));
    const allow = async (...tools: string[]) => {
      await env.auto({ request: "Fix add", init: { ...env.init, execution: { ...env.init.execution, allow: { coder: tools } } } });
      const seen = plans();
      assert.ok(seen.length >= 2);
      return seen;
    };
    for (const seen of [await allow("run_command"), await allow("fs_write")]) {
      assert.ok(seen.every((c) => c.context.project === undefined && !c.text.includes("project maps")));
    }
    // Listing files doesn't include reading them.
    for (const c of await allow("fs_list")) {
      assert.deepEqual(c.context.project, { files: { ".": ["add.mjs", "check.mjs"] } });
      assert.ok(!c.text.includes("declarations with line numbers"));
    }

    Object.assign(env.init.models.m, { tags: ["private"] });
    const { sw, dispatch } = await env.manual();
    await dispatch();
    assert.equal(mayMap(sw), true);
    await dispatch({ private: true }, 2);
    assert.equal(mayMap(sw), false);
    sw.config.privacy = { default_private: true };
    assert.equal(mayMap(sw), true);
  });

  it("plans without a map when the workspace can't be read", async (t) => {
    const env = setup(t, fix);
    const lookup = env.coordinator.reviewWorkspace.bind(env.coordinator);
    env.coordinator.reviewWorkspace = () => { throw new Error("gone"); };
    const run = await env.auto({ change_review: "off" });
    env.coordinator.reviewWorkspace = lookup;
    const plan = env.contexts.find((c) => c.text.includes("REQUEST: PLAN"))!;
    assert.equal(plan.context.project, undefined);
    assert.ok(env.contexts.some((c) => c.text.includes("REQUEST: DECOMPOSE")), run.failure_reason);
  });

  for (const [name, change] of Object.entries<(gates: AcceptanceGate[]) => AcceptanceGate[]>({
    drops: () => [],
    "removes the check from": (g) => g.map(({ check: _, ...rest }) => rest),
    "removes human approval from": (g) => g.map(({ requires_human: _, ...rest }) => rest),
  })) {
    it(`restores a required gate when a model plan ${name} it`, async (t) => {
      const env = setup(t, fix, { plan: (suggested) => ({ ...suggested, gates: change(suggested.gates) }) });
      const run = await env.auto({ init: { ...env.init, execution: { ...env.init.execution, required_gates: [{ ...testsPass, requires_human: true }] } } });
      assert.equal(run.status, "awaiting_human", run.failure_reason);
      const gate = env.coordinator.getSwarm(run.swarm_id).blackboard.plan!.gates.find((g) => g.gate_id === "tests_pass")!;
      assert.deepEqual(gate.check, testsPass.check);
      assert.equal(gate.requires_human, true);
    });
  }
});

describe("signed approvals with checks", () => {
  it("accepts a signature when only test output changed, hides secrets, and outlives the request once delivered", async (t) => {
    const signer = await testSigner();
    process.env.BUILDING_BLOCKS_APPROVERS = signer.config;
    t.after(() => { delete process.env.BUILDING_BLOCKS_APPROVERS; });
    const secret = "sk-" + "a1B2".repeat(12);
    const env = setup(t, () => submit({ note: secret }));
    fs.writeFileSync(env.file("check.mjs"), "console.log(process.hrtime.bigint())");
    const checkpoint_path = crypto.randomUUID() + ".json";
    const run = await env.auto({ init: { ...env.init, checkpoint_path, execution: { ...env.init.execution, required_gates: [{ ...testsPass, requires_human: true }] } } });
    assert.equal(run.status, "awaiting_human", run.failure_reason);
    const file = run.gate_results!.find((g) => g.gate_id === "tests_pass")!.approval_request!;
    assert.ok(!fs.readFileSync(file, "utf8").includes(secret));
    const signed = await signer.sign(file);
    const done = await runAutonomousSwarm(env.coordinator, { swarm_id: run.swarm_id, human_gate_results: [{ ...signed, notes: "I love it" }] });
    assert.equal(done.status, "delivered", done.failure_reason);
    assert.equal(done.gate_results![0].notes, "Signed approval. Unsigned note from the caller: I love it");
    assert.equal(done.gate_results![0].trust, "human_verified");
    // Two days later the finished run still opens.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 2 * 86400000 });
    const later = setup(t, () => submit());
    assert.equal((await later.coordinator.resumeSwarm(checkpoint_path)).final?.status, "delivered");
    // A server without keys can't vouch for the signature.
    delete process.env.BUILDING_BLOCKS_APPROVERS;
    const keyless = setup(t, () => submit());
    const result = (await keyless.coordinator.resumeSwarm(checkpoint_path)).final!.gate_results[0];
    assert.equal(result.trust, "human_asserted");
    assert.equal(result.approver, undefined);
  });

  it("shows work line by line without letting it imitate the screen", () => {
    const text = reviewText({ code: "a\nYOU ARE DECIDING\r\n\x1b[2Jb", name: "Zoë \u202e" });
    assert.equal(text, '\ncode:\n  | a\n  | YOU ARE DECIDING\n  | \\u{1b}[2Jb\nname: "Zoë \\u{202e}"');
    const long = "x".repeat(100);
    assert.notEqual(reviewText({ code: long }), reviewText({ code: long.slice(0, 74) + "\n" + long.slice(74) }));
    const deep = reviewText({ a: { b: { c: { d: { e: " ".repeat(200) + "gate_id: other", ["k".repeat(80) + "END"]: 1 } } } } });
    assert.ok(deep.split("\n").every((line) => line.length <= 80));
    assert.match(deep, /END: 1$/);
    assert.equal(reviewText({ a: [], b: {}, c: "", d: null, e: "1", f: 1, g: ["x"], h: { 0: "x" }, "[0]": true }),
      '\na: []\nb: {}\nc: ""\nd: null\ne: "1"\nf: 1\ng:\n  [0]: "x"\nh:\n  0: "x"\n"[0]": true');
    assert.equal(reviewText("Cafe\u0301"), '"Café"');
  });
});

describe("manual merge", () => {
  it("runs checks through checkAndMerge, and fails closed without them or after later work", async (t) => {
    const env = setup(t, fix);
    const { swarm_id, dispatch, sw } = await env.manual();
    const task = await dispatch();
    await env.coordinator.reviewTask({ swarm_id, task_id: task.task_id, verdict: "accept" });
    const claim = { swarm_id, gate_results: [{ gate_id: "tests_pass", passed: true }] };
    assert.throws(() => env.coordinator.mergeSwarm(claim), /has not run/);
    await env.coordinator.runGateChecks(swarm_id);
    sw.workspace_revision!++;
    assert.throws(() => env.coordinator.mergeSwarm(claim), /has not run/);
    fs.writeFileSync(env.file("add.mjs"), BROKEN);
    await assert.rejects(env.coordinator.checkAndMerge(claim), /exited with code 1/);
    fs.writeFileSync(env.file("add.mjs"), FIXED);
    const final = await env.coordinator.checkAndMerge({ swarm_id });
    assert.equal(final.gate_results[0].trust, "executable");
  });

  it("needs both a passing check and a human decision when a gate asks for both", async (t) => {
    const env = setup(t, fix);
    const { swarm_id, dispatch } = await env.manual({ ...env.init.execution, required_gates: [{ ...testsPass, requires_human: true }] });
    const task = await dispatch();
    await env.coordinator.reviewTask({ swarm_id, task_id: task.task_id, verdict: "accept" });
    await assert.rejects(env.coordinator.checkAndMerge({ swarm_id }), /waiting for an explicit decision/);
    assert.equal((await env.coordinator.checkAndMerge({ swarm_id, gate_results: [{ gate_id: "tests_pass", passed: true }] })).status, "delivered");
  });

  it("checks files for content and JSON", async (t) => {
    const env = setup(t, () => submit());
    const gate = (gate_id: string, check: AcceptanceGate["check"]) => ({ gate_id, owner: "orchestrator" as const, criteria: [], check });
    const { swarm_id, sw } = await env.manual({ workspace: "app", required_gates: [
      gate("has", { type: "file", path: "add.mjs", contains: "a - b" }), gate("lacks", { type: "file", path: "add.mjs", contains: "a + b" }),
      gate("json", { type: "file", path: "add.mjs", json: true }), gate("missing", { type: "file", path: "nope.txt" }),
    ] });
    await env.coordinator.runGateChecks(swarm_id);
    assert.deepEqual(Object.values(sw.gate_evidence!).map((e) => e.passed), [true, false, false, false]);
    assert.ok(!JSON.stringify(sw.gate_evidence).includes(env.root.replace(/\\/g, "\\\\")), "host paths stay private");
  });
});

describe("several checks in one batch", () => {
  const node = (code: string) => ({ argv: [process.execPath, "-e", code], timeout_ms: 20_000 });
  const cmd = (command: string): AcceptanceGate => ({ gate_id: command, owner: "orchestrator", criteria: [], check: { type: "command", command } });
  const evidence = async (t: TestContext, commands: Record<string, string>, gates: AcceptanceGate[]) => {
    const env = setup(t, () => submit());
    env.coordinator = createBuildingBlocksServer({ adapters: env.registry, execution: { root: env.root,
      commands: Object.fromEntries(Object.entries(commands).map(([k, v]) => [k, node(v)])) } }).coordinator;
    env.coordinator.profiles.register(profile());
    const { swarm_id, suggested_plan } = await env.coordinator.initSwarm({ ...env.init, request: "coding", profile_hint: "coding", complexity: "M",
      execution: { workspace: "app", required_gates: gates } });
    env.coordinator.submitPlan(suggested_plan!);
    await env.coordinator.runGateChecks(swarm_id);
    return env.coordinator.getSwarm(swarm_id).gate_evidence!;
  };
  const remove = 'require("fs").rmSync("add.mjs", { force: true })';

  it("checks files after commands, even when a command deletes the file", async (t) => {
    const e = await evidence(t, { clean: remove }, [{ gate_id: "report", owner: "orchestrator", criteria: [], check: { type: "file", path: "add.mjs" } }, cmd("clean")]);
    assert.deepEqual([e.report.passed, e.clean.passed], [false, true]);
  });

  it("repeats commands when a later one undoes an earlier one", async (t) => {
    const e = await evidence(t, { exists: 'require("fs").statSync("add.mjs")', clean: remove }, [cmd("exists"), cmd("clean")]);
    assert.equal(e.exists.passed, false);
  });

  it("accepts a repeatable build and rejects commands that never settle", async (t) => {
    const ok = 'process.exit(0)';
    const build = await evidence(t, { build: 'require("fs").writeFileSync("out.js", "same")', lint: ok }, [cmd("build"), cmd("lint")]);
    assert.deepEqual([build.build.passed, build.lint.passed], [true, true]);
    const never = await evidence(t, { stamp: 'require("fs").appendFileSync("out.js", "x")', lint: ok }, [cmd("stamp"), cmd("lint")]);
    assert.deepEqual([never.stamp.passed, never.lint.passed], [false, false]);
    assert.match(never.lint.summary, /keep changing the workspace/);
    const write = (x: string) => `require("fs").writeFileSync("state", "${x}")`;
    const reverted = await evidence(t, { good: write("good"), verify: 'process.exit(require("fs").readFileSync("state", "utf8") === "good" ? 0 : 1)', bad: write("bad") },
      [cmd("good"), cmd("verify"), cmd("bad")]);
    assert.equal(reverted.verify.passed, false, "a state that was reverted is not the delivered one");
    const failing = await evidence(t, { good: write("good"), verify: 'process.exit(require("fs").readFileSync("state", "utf8") === "good" ? 0 : 1)', bad: `${write("bad")}; process.exit(1)` },
      [cmd("good"), cmd("verify"), cmd("bad")]);
    assert.deepEqual(Object.values(failing).map((e) => e.passed), [false, false, false]);
  });
});

describe("tool grants", () => {
  it("is off unless the operator enables it, and rejects bad requests", async (t) => {
    const off = setup(t, () => submit(), { config: null });
    await assert.rejects(off.manual(), /not enabled on this server/);
    const env = setup(t, () => submit());
    await assert.rejects(env.manual({ workspace: "../" }), /inside the workspace/);
    await assert.rejects(env.manual({ workspace: "missing" }), /existing directory/);
    await assert.rejects(env.manual({ workspace: "app", allow: { coder: ["shell"] } }), /Unknown tool "shell"/);
    await assert.rejects(env.manual({ workspace: "app", required_gates: [{ gate_id: "g", owner: "orchestrator", criteria: [] }] }), /needs a check/);
    await env.manual();
    await assert.rejects(env.manual(), /overlaps/);
    await assert.rejects(env.manual({ workspace: "." }), /overlaps/);
  });

  it("delivers newly arrived interface changes between tool turns", async t => {
    let received = "";
    const env = setup(t, (req, turn, id) => {
      if (turn === 1) return { tool_calls: [{ ...use("peer_update", {kind:"interface_change",body:"signature " + id}), signature: "opaque" }] };
      assert.match(JSON.stringify(req.messages), /"signature":"opaque"/);
      received += JSON.stringify(req.messages.at(-1));
      return submit();
    });
    const {dispatch,sw} = await env.manual({workspace:"app"});
    const tasks = await Promise.all([1,2].map(i => dispatch({inputs:{files:["add.mjs"]}},i)));
    assert.equal(tasks.filter(t=>t.status === "awaiting_review").length,2);
    assert.equal(sw.updates?.filter(u=>u.kind==="interface_change").length,2);
    assert.match(received,/signature task_/);
  });

  it("answers a specialist that is still working from a finished peer's result", async t => {
    const work = { specialist_role: "coder", output_spec: "JSON", acceptance: ["ok"] };
    let turns = 0, answered = false;
    const env = setup(t, (req, turn) => {
      if (req.system!.startsWith("Answer in plain English")) return { stop_reason: "end_turn", text: "Use item_id" } as never;
      if (!JSON.stringify(req.messages[0]).includes("Ask about ids")) return submit({ field: "item_id" });
      if (turn === 1) return { tool_calls: [use("peer_update", { kind: "question", to: "dev_coder_1", body: "Which field?" })] };
      turns = turn;
      answered ||= JSON.stringify(req.messages).includes("Use item_id");
      return answered || turn > 6 ? submit() : { tool_calls: [use("fs_list")] };
    }, { claim: true, tasks: [{ ...work, objective: "Pick a field", agent_id: "dev_coder_1" },
      { ...work, objective: "Ask about ids", agent_id: "dev_coder_2", depends_on_local: [0] }] });
    const run = await env.auto({ init: { ...env.init, execution: { workspace: "app", required_gates: [] } } });
    assert.equal(run.status, "delivered", run.failure_reason);
    assert.equal(answered, true, `No answer after ${turns} turns`);
    assert.equal(env.coordinator.getSwarm(run.swarm_id).answer_calls, 1);
  });

  it("repeats updates for a new attempt, groups accepted work into one issue and says what is private", async t => {
    let speak = false;
    const prompts: string[] = [];
    const env = setup(t, req => {
      prompts.push(JSON.stringify(req.messages[0]));
      return { tool_calls: [use(SUBMIT, { ...envelope({ ok: "hidden-value" }), ...(speak ? { updates: [{ kind: "interface_change", body: "add takes three numbers" }] } : {}) })] };
    });
    const { dispatch, sw, swarm_id } = await env.manual({ workspace: "app" });
    const files = { inputs: { files: ["add.mjs"] } };
    const done = [await dispatch(files, 1), await dispatch(files, 1)];
    for (const { task_id } of done) await env.coordinator.reviewTask({ swarm_id, task_id, verdict: "accept" });
    speak = true;
    await dispatch(files, 1);
    speak = false;
    const issues = sw.blackboard.issues.filter(i => i.summary.includes("interface update"));
    assert.equal(issues.length, 1);
    for (const { task_id } of done) assert(issues[0].summary.includes(task_id));
    assert.match(issues[0].summary, /three numbers/);

    const second = await dispatch(files, 2);
    await env.coordinator.reviewTask({ swarm_id, task_id: second.task_id, verdict: "revise", feedback: ["Again"], auto_redispatch: true });
    assert.equal(sw.tasks[second.task_id].execution_attempts, 2);
    for (const prompt of prompts.slice(-2)) assert.match(prompt, /three numbers/);

    sw.tasks[done[0].task_id].spec.private = true;
    await dispatch({ depends_on: [done[0].task_id] }, 2);
    assert.match(prompts.at(-1)!, /Private upstream work is not shown/);
    assert.doesNotMatch(prompts.at(-1)!, /hidden-value/);
  });

  it("defaults to read-only and refuses tools at run time, whatever the model asks for", async (t) => {
    const seen: Array<Record<string, any>> = [];
    const env = setup(t, (req, turn) => {
      if (turn === 1) return { tool_calls: [use("fs_write", { path: "x.txt", content: "x" }), use("run_command", { name: "test" }), use("artifact_read", { artifact_ref: "sha256:00" }), use("fs_read", { path: "add.mjs" })] };
      seen.push(...results(req));
      return submit();
    });
    const { dispatch, sw } = await env.manual({ workspace: "app" });
    assert.equal((await dispatch()).status, "awaiting_review");
    assert.deepEqual(seen.map((r) => r.ok !== false), [false, false, false, true]);
    assert.match(seen[0].error, /not allowed/);
    assert.equal(fs.existsSync(env.file("x.txt")), false);
    assert.equal(sw.workspace_revision, 0);
    const offered = env.mock.calls.find((c) => c.ctx.tier === "specialist")!.req.tools!.map((x) => x.name);
    assert.deepEqual(offered, ["fs_list", "fs_read", "fs_search", "swarm_message", "peer_update", SUBMIT]);
  });

  it("lets a profile narrow the grant but never widen it", async (t) => {
    const p = profile();
    p.team_templates[0].specialists[0].tool_allowlist = ["fs_read", "run_command"];
    const env = setup(t, () => submit(), { profile: p });
    const { sw } = await env.manual({ workspace: "app", allow: { "*": ["fs_read", "fs_list"] } });
    assert.deepEqual(sw.teams.dev.specialists[0].tool_allowlist, ["fs_read"]);
  });

  it("fails clearly when the model cannot call tools", async (t) => {
    const env = setup(t, () => submit(), { caps: { tool_calling: false } });
    const { dispatch } = await env.manual();
    const task = await dispatch();
    assert.equal(task.status, "failed");
    assert.equal(env.mock.calls.length, 0);
  });

  it("forces a final report at the iteration cap", async (t) => {
    const env = setup(t, (req) => typeof req.tool_choice === "object" ? submit({ partial: true }) : { tool_calls: [use("fs_list")] });
    const { dispatch, sw } = await env.manual();
    sw.limits.max_tool_iterations = 3;
    const task = await dispatch();
    assert.equal(task.status, "awaiting_review", task.error?.message);
    assert.equal(sw.tool_log!.length, 3);
  });

  it("runs calls sent alongside a report, and asks for the report again", async (t) => {
    const env = setup(t, (_req, turn) => turn === 1
      ? { tool_calls: [use("fs_write", { path: "new.txt", content: "x" }), ...submit({ claim: 1 }).tool_calls] }
      : submit({ claim: 2 }));
    const { dispatch } = await env.manual();
    const task = await dispatch();
    assert.equal(task.status, "awaiting_review", task.error?.message);
    assert.equal(fs.readFileSync(env.file("new.txt"), "utf8"), "x");
    assert.deepEqual(task.envelope!.deliverable, { claim: 2 });
  });
});

describe("resume", () => {
  const saved = async (t: TestContext, commands?: ExecutionConfig["commands"], specialist = fix) => {
    const env = setup(t, specialist);
    if (commands) {
      env.coordinator = createBuildingBlocksServer({ adapters: env.registry, execution: { root: env.root, commands } }).coordinator;
      env.coordinator.profiles.register(profile());
    }
    const name = `exec-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
    const { swarm_id, suggested_plan } = await env.coordinator.initSwarm({ ...env.init, request: "coding", profile_hint: "coding", complexity: "M", checkpoint_path: name });
    env.coordinator.submitPlan(suggested_plan!);
    env.coordinator.spawnTeam(swarm_id);
    await env.coordinator.runGateChecks(swarm_id);
    const file = env.coordinator.getSwarm(swarm_id).checkpoint_path!;
    const tamper = (change: (sw: any) => void) => {
      const sw = JSON.parse(fs.readFileSync(file, "utf8"));
      change(sw);
      fs.writeFileSync(file, JSON.stringify(sw));
    };
    const task = { swarm_id, team_id: "dev", specialist_role: "coder", task: { objective: "Fix", output_spec: "JSON", acceptance: ["ok"] } };
    const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
    return { ...env, name, swarm_id, tamper, task, read };
  };

  it("keeps the workspace locked until the caller authorizes it again", async (t) => {
    const env = await saved(t);
    const resumed = await env.coordinator.resumeSwarm(env.name);
    assert.deepEqual(resumed.gate_evidence, {});
    assert.match(env.coordinator.executionLocked(resumed)!, /swarm_resume again/);
    await assert.rejects(env.coordinator.dispatchTask(env.task), /can't authorize/);
    await assert.rejects(runAutonomousSwarm(env.coordinator, { swarm_id: env.swarm_id }), /can't authorize/);
    await env.coordinator.runGateChecks(env.swarm_id);
    assert.equal(resumed.gate_evidence!.tests_pass.passed, false);

    const again = await env.coordinator.resumeSwarm(env.name, { execution: env.init.execution });
    assert.equal(env.coordinator.executionLocked(again), undefined);
    assert.equal((await env.coordinator.dispatchTask(env.task)).status, "awaiting_review");
    assert.equal(fs.readFileSync(env.file("add.mjs"), "utf8"), FIXED);
  });

  it("keeps a profile's tool limits under another name, another profile, and after a resume without the profile", async (t) => {
    const env = setup(t);
    const limited = profile();
    const [dev] = limited.team_templates;
    dev.specialists[0].tool_allowlist = ["fs_write"];
    limited.team_templates.push({ ...structuredClone(dev), team_id: "readers", produces: ["notes"], specialists: [{ ...dev.specialists[0], tool_allowlist: ["fs_read"] }] });
    Object.assign(limited, { profile_id: "limited", integration_order: ["dev", "readers"] });
    env.coordinator.profiles.registerCustom(limited);
    const open = structuredClone(limited);
    open.profile_id = "open";
    for (const team of open.team_templates) team.specialists[0].tool_allowlist = [];
    env.coordinator.profiles.registerCustom(open);
    const start = async (change: (plan: any) => void, profile_hint = "limited", older = false) => {
      const name = `limits-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
      const { swarm_id, suggested_plan } = await env.coordinator.initSwarm({ ...env.init, request: "coding", profile_hint, complexity: "M", checkpoint_path: name });
      change(suggested_plan);
      env.coordinator.submitPlan(suggested_plan!);
      env.coordinator.spawnTeam(swarm_id);
      const tools = (sw: any) => Object.fromEntries(Object.values<any>(sw.teams).map((team) => [team.team_id, team.specialists[0].tool_allowlist]));
      const before = tools(env.coordinator.getSwarm(swarm_id));
      const { coordinator } = createBuildingBlocksServer({ adapters: env.registry, execution: { root: env.root, commands: {} } });
      fs.copyFileSync(env.coordinator.getSwarm(swarm_id).checkpoint_path!, env.coordinator.getSwarm(swarm_id).checkpoint_path!.replace(name, "copy-" + name));
      if (older) {
        coordinator.profiles.registerCustom(open);
        const file = env.coordinator.getSwarm(swarm_id).checkpoint_path!.replace(name, "copy-" + name);
        const saved: any = readCheckpoint(file);
        delete saved.plan_requirements.plan_tool_limits;
        fs.writeFileSync(file, JSON.stringify(saved));
      }
      const after = tools(await coordinator.resumeSwarm("copy-" + name, { execution: { workspace: "app", allow: { coder: ["fs_read", "fs_write"] } } }));
      env.coordinator.terminateSwarm(swarm_id, "Checked");
      return [before, after];
    };
    const kept = { dev: ["fs_write"], readers: ["fs_read"] };
    assert.deepEqual(await start(() => {}), [kept, kept]);
    assert.deepEqual(await start((plan) => { plan.profile_id = "made_up"; }), [kept, kept]);
    assert.deepEqual(await start((plan) => { plan.profile_id = "limited"; }, "open"), [kept, kept], "The plan's own profile is gone after the resume.");
    // An older checkpoint without recorded limits, whose own profile is still there.
    const legacy = await start((plan) => { plan.profile_id = "limited"; }, "open", true);
    assert.deepEqual(legacy, [kept, kept], "A resume can't add tools when the limits are unknown.");
    const renamed = { dev: ["fs_write"], helpers: [] };
    assert.deepEqual(await start((plan) => {
      plan.teams[1].team_id = "helpers";
      plan.integration_order = ["dev", "helpers"];
      plan.contracts = [];
    }), [renamed, renamed], "Teams with that role share no tool, so an unknown one gets none.");
  });

  it("takes grants from the caller, not from an edited checkpoint", async (t) => {
    const env = await saved(t);
    env.tamper((sw) => {
      sw.execution.allow = { "*": ["fs_write", "run_command"] };
      for (const a of sw.teams.dev.specialists) a.tool_allowlist = ["fs_write", "run_command"];
    });
    const sw = await env.coordinator.resumeSwarm(env.name, { execution: { workspace: "app", required_gates: [testsPass] } });
    assert.deepEqual(sw.teams.dev.specialists[0].tool_allowlist, ["fs_list", "fs_read", "fs_search"]);
    assert.deepEqual({ ...sw.execution!.allow }, { "*": ["fs_list", "fs_read", "fs_search"] });
  });

  it("keeps an open swarm able to save after a rejected resume", async (t) => {
    const env = await saved(t);
    await assert.rejects(env.coordinator.resumeSwarm(env.name, { execution: { workspace: "other" } }), /is in workspace/);
    await env.coordinator.dispatchTask(env.task);
    assert.equal(Object.keys(env.read().tasks).length, 1);
  });

  it("returns the lock to its real owner after another coordinator's resume is rejected", async (t) => {
    const env = await saved(t);
    const other = createBuildingBlocksServer({ adapters: env.registry, execution: { root: env.root, commands: { test: { argv: [process.execPath, "check.mjs"] } } } }).coordinator;
    other.profiles.register(profile());
    await other.resumeSwarm(env.name, { execution: env.init.execution });
    await assert.rejects(env.coordinator.resumeSwarm(env.name, { execution: { workspace: "other" } }), /is in workspace/);
    assert.equal((await other.dispatchTask(env.task)).status, "awaiting_review");
    assert.equal(Object.values<any>(env.read().tasks)[0].status, "awaiting_review");
    await env.coordinator.dispatchTask(env.task).catch(() => {});
    assert.equal(Object.keys(env.read().tasks).length, 1, "the replaced coordinator can't save");
  });

  it("refuses to resume under a running autonomous mission", async (t) => {
    const attempts: Promise<unknown>[] = [];
    const name = `exec-auto-${Date.now()}.json`;
    const env = setup(t, (req, turn, id) => {
      if (turn === 1) attempts.push(env.coordinator.resumeSwarm(name).then(() => "resumed", (e) => e.message));
      return fix(req, turn, id);
    });
    const run = await env.auto({ init: { ...env.init, checkpoint_path: name } });
    assert.match(String(await attempts[0]), /autonomous run in progress/);
    assert.equal(run.status, "delivered", run.failure_reason ?? "");
  });

  it("refuses to resume under a continuation that was waiting for a person", async (t) => {
    const name = `exec-human-${Date.now()}.json`;
    const seen: string[] = [];
    let attempt: Promise<string> | undefined;
    const env = setup(t, fix, { onIntegrate: (n) => {
      if (n === 2) attempt = env.coordinator.resumeSwarm(name).then(() => "resumed", (e) => e.message);
      return { action: "deliver", rationale: "ok" };
    } });
    const execution = { ...env.init.execution, required_gates: [{ ...testsPass, requires_human: true }] };
    const paused = await env.auto({ init: { ...env.init, execution, checkpoint_path: name } });
    seen.push(paused.status);
    let early: Promise<string> | undefined;
    const done = await runAutonomousSwarm(env.coordinator, { swarm_id: paused.swarm_id,
      onSwarm: () => { early = env.coordinator.resumeSwarm(name).then(() => "resumed", (e) => e.message); }, human_gate_results: [{ gate_id: "tests_pass", passed: true }] });
    seen.push(done.status);
    assert.deepEqual(seen, ["awaiting_human", "delivered"]);
    assert.match(await early!, /autonomous run in progress/);
    assert.match(await attempt!, /autonomous run in progress/);
  });

  it("can resume twice after a crash, first locked and then authorized", async (t) => {
    const name = `exec-crash-${Date.now()}.json`;
    const copy = name.replace("crash", "copy");
    const env = setup(t, (req, turn, id) => {
      // A copy taken mid-run is what a crash would leave behind.
      const file = env.coordinator.getSwarm(swarmId()).checkpoint_path!;
      if (turn === 1) fs.copyFileSync(file, path.join(path.dirname(file), copy));
      return fix(req, turn, id);
    });
    const swarmId = () => [...env.coordinator["swarms"].keys()][0];
    await env.auto({ init: { ...env.init, checkpoint_path: name } });
    const { coordinator } = createBuildingBlocksServer({ adapters: env.registry, execution: { root: env.root, commands: { test: { argv: [process.execPath, "check.mjs"] } } } });
    coordinator.profiles.register(profile());
    assert.ok(coordinator.executionLocked(await coordinator.resumeSwarm(copy)));
    assert.equal(coordinator.executionLocked(await coordinator.resumeSwarm(copy, { execution: env.init.execution })), undefined);
  });

  it("doesn't let work from before a resume overwrite the resumed checkpoint", async (t) => {
    const env = await saved(t, { slow: { argv: [process.execPath, "-e", "setTimeout(() => {}, 60000)"] }, test: { argv: [process.execPath, "check.mjs"] } },
      (_req, turn) => turn === 1 ? { tool_calls: [use("run_command", { name: "slow" })] } : submit());
    const old = env.coordinator.dispatchTask(env.task);
    while (!env.read().tasks || !Object.values<any>(env.read().tasks).some((x) => x.status === "running")) await new Promise((r) => setTimeout(r, 10));
    const sw = await env.coordinator.resumeSwarm(env.name, { execution: env.init.execution });
    assert.deepEqual([(await old).status, (await old).error!.retryable], ["failed", true], "the waiting caller sees the interruption");
    // Queue behind the cancelled command, so its late callback has finished too.
    await env.coordinator.runGateChecks(env.swarm_id);
    const task = Object.values<any>(env.read().tasks)[0];
    assert.equal(task.status, "failed");
    assert.match(task.error.message, /interrupted by restart/);
    assert.equal(env.read().recovered_at, sw.recovered_at);
  });

  it("refuses a checkpoint whose plan or workspace no longer matches", async (t) => {
    const env = await saved(t);
    await assert.rejects(env.coordinator.resumeSwarm(env.name, { execution: { workspace: "other" } }), /is in workspace "app"/);
    env.tamper((sw) => { delete sw.blackboard.plan.gates[0].check; sw.plan_requirements.gates = []; });
    await assert.rejects(env.coordinator.resumeSwarm(env.name, { execution: env.init.execution }), /must preserve required gate "tests_pass"/);
  });
});

describe("artifact references", () => {
  it("lets a dependent specialist read a truncated upstream deliverable in full, and nothing else", async (t) => {
    const big = { body: "x".repeat(30_000), tail: "TAIL_SENTINEL" };
    let full = "";
    let refused: Record<string, any> = {};
    let ref = "";
    const env = setup(t, (req, turn, id) => {
      const prompt = (req.messages[0].content[0] as { text: string }).text;
      if (!prompt.includes("artifact_ref")) return submit(big);
      if (turn === 1) return { tool_calls: [use("artifact_read", { artifact_ref: ref }), use("artifact_read", { artifact_ref: `sha256:${sha256("other")}` })] };
      const [first, second] = results(req);
      full += first.text;
      if (second) refused = second;
      return first.next_offset === null ? submit() : { tool_calls: [use("artifact_read", { artifact_ref: ref, offset: first.next_offset })] };
    });
    const { swarm_id, sw, dispatch } = await env.manual(undefined);
    const upstream = await dispatch();
    await env.coordinator.reviewTask({ swarm_id, task_id: upstream.task_id, verdict: "accept" });
    ref = sw.artifacts![upstream.task_id].content_ref!;
    const task = await dispatch({ inputs: { upstream: { artifact_ref: ref } } });
    assert.equal(task.status, "awaiting_review", task.error?.message);
    assert.deepEqual(JSON.parse(full), big);
    assert.equal(refused.ok, false);
  });
});

describe("workspace confinement", () => {
  const open = (t: TestContext) => {
    const env = setup(t, () => submit());
    return { ...env, ws: new ExecutionRuntime({ root: env.root }).workspace("app") };
  };

  it("rejects escapes, protected files and reserved names", (t) => {
    const { ws, file } = open(t);
    fs.mkdirSync(file(".git"));
    fs.writeFileSync(file(".git/config"), "secret");
    fs.writeFileSync(file(".env"), "KEY=1");
    for (const bad of ["../outside.txt", "a/../../outside.txt", "..\\outside.txt", "/etc/passwd", "C:\\Windows\\win.ini", "C:x", "add.mjs:stream",
      ".git/config", ".GIT/config", "sub/.git/hooks/x", ".env", ".env.local", "nul", "con.txt", "add.mjs.", "add.mjs ", "a\0b"]) {
      assert.throws(() => ws.read(bad), /must be relative|protected|reserved|null bytes/, bad);
      assert.throws(() => ws.write(bad, "x"), /must be relative|protected|reserved|null bytes/, bad);
    }
    assert.deepEqual(ws.list(".", true).entries, ["add.mjs", "check.mjs"]);
    assert.deepEqual(ws.search("KEY").matches, []);
    assert.equal(ws.write(".env.example", "KEY=").created, true);
  });

  it("does not follow links out of the workspace", (t) => {
    const { ws, file, root } = open(t);
    fs.mkdirSync(path.join(root, "private"));
    fs.writeFileSync(path.join(root, "private", "x.txt"), "private");
    // Junctions need no privilege on Windows. Other platforms ignore the type.
    fs.symlinkSync(path.join(root, "private"), file("link"), "junction");
    assert.throws(() => ws.read("link/x.txt"), /leaves the workspace/);
    assert.throws(() => ws.write("link/new.txt", "x"), /leaves the workspace/);
    assert.throws(() => ws.list("link"), /leaves the workspace/);
    assert.ok(!ws.list(".", true).entries.some((e) => e.startsWith("link")));
    fs.symlinkSync(file("gone"), file("dangling"), "junction");
    assert.throws(() => ws.write("dangling/x", "x"), /broken link/);
    fs.mkdirSync(file(".git"));
    fs.symlinkSync(file(".git"), file("alias"), "junction");
    assert.throws(() => ws.write("alias/config", "x"), /protected/);
    assert.throws(() => new ExecutionRuntime({ root: file("") }).workspace("link"), /leaves the execution root/);
    assert.throws(() => new ExecutionRuntime({ root: file("") }).workspace("alias"), /is protected/);
  });

  it("skips named pipes instead of waiting on them", { skip: process.platform === "win32" }, (t) => {
    const { ws, file } = open(t);
    execFileSync("mkfifo", [file("pipe")]);
    assert.deepEqual(ws.search("return").matches, []);
    assert.throws(() => ws.search("x", "pipe").matches.length || ws.read("pipe"), /is not a file/);
  });

  it("requires the current hash to replace a file", (t) => {
    const { ws } = open(t);
    assert.throws(() => ws.write("add.mjs", "x"), /already exists/);
    const { sha256: hash } = ws.read("add.mjs");
    const next = ws.write("add.mjs", "one", hash);
    assert.throws(() => ws.write("add.mjs", "two", hash), /changed since you read it/);
    assert.equal(ws.write("add.mjs", "two", next.sha256).created, false);
    assert.throws(() => ws.write("new/deep.txt", "x", hash), /no longer exists/);
    assert.equal(ws.write("new/deep.txt", "x").path, "new/deep.txt");
    assert.deepEqual(ws.list("new").entries, ["new/deep.txt"], "no temporary files remain");
  });

  it("validates operator settings", (t) => {
    const { root } = open(t);
    for (const bad of [{ root: "relative" }, { root: path.join(root, "nope") }, { root, commands: { "a b": { argv: ["x"] } } },
      { root, commands: { a: { argv: [] } } }, { root, commands: { a: { argv: ["x"], timeout_ms: 0 } } }]) {
      assert.throws(() => new ExecutionRuntime(bad as ExecutionConfig));
    }
  });
});

describe("commands", () => {
  const node = (code: string, timeout_ms = 20_000) => ({ argv: [process.execPath, "-e", code], timeout_ms });

  it("hides ambient secrets and bounds output", async () => {
    process.env.EXEC_TEST_SECRET = "hunter2-hunter2";
    try {
      const env = await runCommand(node("console.log(JSON.stringify(process.env))"), tmpdir());
      assert.equal(env.ok, true);
      assert.doesNotMatch(env.output, /hunter2/);
    } finally { delete process.env.EXEC_TEST_SECRET; }
    const big = await runCommand(node("process.stdout.write('x'.repeat(100000) + 'END')"), tmpdir());
    assert.equal(big.output_bytes, 100_003);
    const split = await runCommand(node("process.stdout.write('ghp_' + 'FAKE'.repeat(8) + ' '.repeat(32752))"), tmpdir());
    assert.ok(!split.output.includes("FAKE"));
    const over = await runCommand(node("process.stdout.write('x\\n'.repeat(1000000) + '3 tests failed')"), tmpdir());
    assert.match(over.output, /3 tests failed$/, "long output keeps its tail");
    assert.ok(over.output.length <= 32 * 1024);
    assert.equal(over.output_bytes, 2_000_014);
    assert.ok(big.output.length <= 32 * 1024 && big.output.endsWith("END"));
  });

  it("stops the whole process tree on timeout and cancellation", async (t) => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "exec-tree-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const beat = path.join(dir, "beat");
    const grandchild = `setInterval(() => require("fs").appendFileSync("beat", "."), 20)`;
    const parent = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "inherit" }); setInterval(() => {}, 1000)`;
    const slow = await runCommand(node(parent, 1500), dir);
    assert.equal(slow.ok, false);
    assert.match(slow.error!, /timed out/);
    await new Promise((r) => setTimeout(r, 200));
    const size = fs.statSync(beat).size;
    assert.ok(size > 0, "the grandchild ran");
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fs.statSync(beat).size, size, "the grandchild stopped");

    const stop = new AbortController();
    const running = runCommand(node("setInterval(() => {}, 1000)"), dir, stop.signal);
    setTimeout(() => stop.abort(), 50);
    assert.match((await running).error!, /cancelled/);
  });

  it("fails and locks the workspace when a process outlives its command", async (t) => {
    const { root, file } = setup(t, () => submit());
    // A detached child leaves the process group, and its inherited pipe shows it is alive.
    const code = `const c = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "inherit", cwd: require("os").tmpdir() });
      require("fs").writeFileSync("pid", String(c.pid)); c.unref();`;
    const runtime = new ExecutionRuntime({ root, commands: { leak: node(code) } });
    const ws = runtime.workspace("app");
    const res = await ws.run("leak");
    process.kill(Number(fs.readFileSync(file("pid"), "utf8")));
    assert.deepEqual([res.ok, res.still_running], [false, true]);
    await assert.rejects(ws.exclusive(() => 1), /locked/);
    assert.throws(() => runtime.workspace("."), /locked/);
  });

  it("reports a command that cannot start", async () => {
    const res = await runCommand({ argv: ["definitely-not-a-command-xyz"] }, tmpdir());
    assert.match(res.error!, /could not start/);
  });
});

it("delivers under executable trust only with runtime evidence", async t => {
  const env = setup(t, fix);
  const run = await env.auto({ init: { ...env.init, minimum_gate_trust: "executable" } });
  assert.equal(run.delivered, true, run.failure_reason ?? "");
  assert.equal(run.minimum_gate_trust, "executable");
  assert.equal(run.gate_results[0].trust, "executable");
});

it("records that checks stopped when they can't finish", async t => {
  const env = setup(t, fix);
  const { sw, swarm_id } = await env.manual({ workspace: "app", required_gates: [testsPass] });
  t.mock.method(env.coordinator as any, "executionFor", () => { throw new Error("no runtime"); });
  await assert.rejects(env.coordinator.runGateChecks(swarm_id), /no runtime/);
  assert.deepEqual(sw.events.slice(-2).map(e => e.type), ["gate_check_started", "gate_check_stopped"]);
});

describe("suite reports", () => {
  const report = { path: "results.json", format: "json" as const, min_passed: 1 };
  const gate: AcceptanceGate = { ...testsPass, check: { type: "command", command: "test", report } };
  it("requires a fresh bounded report and successful command", async t => {
    const env = setup(t, () => submit());
    const { sw, swarm_id } = await env.manual({ workspace: "app", required_gates: [gate] });
    async function run(script: string) {
      fs.writeFileSync(env.file("check.mjs"), script);
      await env.coordinator.runGateChecks(swarm_id);
      return sw.gate_evidence!.tests_pass;
    }
    const write = `import fs from "node:fs"; fs.writeFileSync("results.json", '{"passed":2,"failures":0,"skipped":0}');`;
    assert.match((await run("")).summary, /does not exist/);
    assert.equal((await run(write)).passed, true);
    assert.match((await run("")).summary, /Stale/);
    assert.match((await run(write + 'fs.utimesSync("results.json", 1, 1);')).summary, /Stale/);
    const failed = await run(write + "process.exit(1)");
    assert.equal(failed.suite?.passed, 2);
    assert.equal(failed.passed, false);
    assert.equal((await run(write.replace("2,", "0,"))).passed, false);
    assert.equal((await run(write.replace(/'.*'/, '"x".repeat(2200000)'))).passed, false);
  });
  it("prevents autonomous plans from adding a report or lowering thresholds", async t => {
    for (const add of [true, false]) {
      const env = setup(t, () => submit(), { plan(plan) {
        if (add) plan.gates.push({ ...gate, gate_id: "another" });
        else plan.gates[0].check.report.min_passed = 0;
        return plan;
      } });
      const run = await env.auto({ init: { ...env.init, execution: { workspace: "app", required_gates: [gate] } } });
      if (add) assert.match(run.failure_reason ?? "", /unapproved report/);
      else assert.deepEqual(env.coordinator.getSwarm(run.swarm_id).blackboard.plan!.gates[0].check, gate.check);
    }
  });
  it("counts outcomes, rejects unsafe or malformed reports and applies thresholds", () => {
    const xml = { ...report, format: "junit" as const };
    const text = '<testsuites><testsuite><testcase name="ok"/><testcase name="oops"><error/></testcase><testcase name="s"><skipped/></testcase></testsuite></testsuites>';
    assert.match(evaluateSuite(text, xml).problem!, /Failures/);
    assert.deepEqual(evaluateSuite(text, xml).suite.failing_tests, ["oops"]);
    assert.match(evaluateSuite(text, { ...xml, max_failures: 1, max_skipped: 0 }).problem!, /Skipped/);
    assert.equal(evaluateSuite(text, { ...xml, max_failures: 1 }).problem, undefined);
    assert.match(evaluateSuite("<testsuite/>", xml).problem!, /zero/);
    for (const bad of ["<!DOCTYPE testsuites>" + text, '<!DOCTYPE t [<!ENTITY e "x">]>' + text.replace("ok", "&e;"),
      text.replace("ok", "&custom;"), text.slice(0, -1)]) {
      assert.throws(() => evaluateSuite(bad, xml));
    }
    assert.throws(() => evaluateSuite('{"passed":1}', report));
    const repeated = text.replace("<error/>", "<failure/><error/><skipped/>").replace("oops", "a &amp;&amp; b");
    assert.deepEqual(evaluateSuite(repeated, xml).suite, { passed: 1, failures: 1, skipped: 1, failing_tests: ["a && b"] });
  });
  it("reads the report written by Node's own test runner", t => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "junit-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, "a.test.mjs"), `import test, { describe } from "node:test";
      test("a && <b>", () => {}); test.skip("later", () => {}); describe("group", () => { test("x < y", () => { throw new Error("<!DOCTYPE html>"); }); });`);
    // A nested runner would otherwise report to this one.
    const { NODE_TEST_CONTEXT: _, ...env } = process.env;
    const { stdout } = spawnSync(process.execPath, ["--test", "--test-reporter=junit", "a.test.mjs"], { cwd: dir, env, encoding: "utf8" });
    const { suite } = evaluateSuite(stdout, { ...report, format: "junit" });
    assert.deepEqual(suite, { passed: 1, failures: 1, skipped: 1, failing_tests: ["x < y"] });
  });
});

it("requires complete host rubric scores even without strict evidence", async t => {
  const gate: AcceptanceGate = { gate_id: "quality", owner: "orchestrator", criteria: [], rubric: [{ name: "clear" }] };
  const env = setup(t, () => submit(), { profile: profile({ acceptance_gates: [gate] }) });
  const { swarm_id, dispatch } = await env.manual({ workspace: "app" });
  const task = await dispatch();
  await env.coordinator.reviewTask({ swarm_id, task_id: task.task_id, verdict: "accept" });
  const merge = (value?: boolean) => env.coordinator.mergeSwarm({ swarm_id, gate_results: [{ gate_id: "quality", passed: true,
    scores: value === undefined ? undefined : [{ name: "clear", value, reason: "Reviewed" }] }] });
  assert.throws(() => merge(), /Missing rubric/);
  assert.throws(() => merge(false), /Failed criteria/);
  assert.equal(merge(true).gate_results[0].trust, "host_asserted");
});

it("runs the documented comparison and detects a changed candidate", t => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "compare-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync("docs/examples/compare", dir, { recursive: true });
  const compare = () => execFileSync(process.execPath, ["compare.mjs"], { cwd: dir, encoding: "utf8", stdio: "pipe" });
  assert.match(compare(), /Matched 5 fixtures/);
  fs.writeFileSync(path.join(dir, "new.mjs"), "export const words = text => text.split(' ');");
  assert.throws(compare, /Word list differs/);
});
describe("isolated task workspaces", () => {
  const execution = { workspace: "app", isolation: "task" as const, allow: { coder: ["fs_read", "fs_write", "run_command"] } };
  const write = (file: string, content: string, original?: string) => use("fs_write", {
    path: file, content, ...(original !== undefined ? { expected_sha256: sha256(original) } : {})
  });
  const folder = (task: {copy_id?: string}) => path.join(tmpdir(), "bb-task-" + task.copy_id);
  const accept = (env: ReturnType<typeof setup>, task: { swarm_id: string; task_id: string }, auto_redispatch = false) =>
    env.coordinator.reviewTask({ swarm_id: task.swarm_id, task_id: task.task_id, verdict: "accept", auto_redispatch });

  it("merges parallel changes, preserves CRLF and the missing final newline, then exposes them to dependents", async t => {
    const base = "one\r\nmiddle\r\nthree";
    let n = 0;
    const env = setup(t, (req, turn) => {
      if (turn !== 1) return submit({ read: results(req)[0].text });
      if (++n === 3) return { tool_calls: [use("fs_read", { path: "text" })] };
      return { tool_calls: [write("file" + n, "ok"), write("text", n === 1 ? base.replace("one","1") : base.replace("three","3"), base)] };
    });
    fs.writeFileSync(env.file("text"), base);
    const { dispatch, sw } = await env.manual(execution);
    const tasks = await Promise.all([1,2].map(i => dispatch({}, i)));
    const dirs = tasks.map(folder);
    assert.equal(fs.existsSync(env.file("file1")), false);
    await Promise.all(tasks.map(task => accept(env, task)));
    assert.equal(sw.workspace_revision, 2);
    assert.ok(dirs.every(dir => !fs.existsSync(dir)));
    for (const name of ["file1","file2"]) assert.equal(fs.readFileSync(env.file(name),"utf8"), "ok");
    const dep = await dispatch({ depends_on: tasks.map(task => task.task_id) });
    assert.deepEqual(dep.envelope?.deliverable, { read: "1\r\nmiddle\r\n3" });
    await accept(env, dep);
  });

  for (const limit of [1, 2]) it("preserves external edits and enforces conflict limit " + limit, async t => {
    const env = setup(t, (_, turn) => turn % 2 ? { tool_calls: [write("new","added"),
      write("add.mjs", FIXED, turn === 1 ? BROKEN : "external")] } : submit());
    const { dispatch, sw } = await env.manual(execution);
    sw.limits.max_review_rounds = limit;
    const task = await dispatch();
    fs.writeFileSync(env.file("add.mjs"), "external");
    const review = await accept(env, task, true);
    assert.equal(task.reviews[0].verdict,"accept");
    assert.match(task.reviews[0].merge_conflicts![0], /add.mjs.*line/);
    assert.equal(fs.existsSync(env.file("new")),false);
    assert.equal(fs.readFileSync(env.file("add.mjs"),"utf8"),"external");
    assert.equal(review.escalated, limit === 1);
    if (limit === 2) {
      await accept(env,task);
      assert.equal(fs.readFileSync(env.file("add.mjs"),"utf8"),FIXED);
    } else assert.equal(task.status,"rejected");
  });

  it("detects create/create, binary and delete/edit together without a partial write", async t => {
    const env = setup(t, (_, turn) => turn === 1 ? { tool_calls: [write("a","a"),write("b","b","before"),write("c","c","before")] } : submit());
    for (const f of ["b","c"]) fs.writeFileSync(env.file(f),"before");
    const { dispatch } = await env.manual(execution);
    const task = await dispatch();
    fs.writeFileSync(env.file("a"), "external");
    fs.writeFileSync(env.file("b"), Buffer.from([0,1]));
    fs.unlinkSync(env.file("c"));
    await accept(env,task);
    assert.deepEqual(task.reviews[0].merge_conflicts,["a (both created)","b (binary edits)","c (delete versus edit)"]);
    assert.equal(task.status,"revision_requested");
  });

  it("retries interrupted work from main and retains the new submission on a second resume", async t => {
    let checkpoint = "";
    let interrupted!: Buffer;
    const env = setup(t, (req,turn) => {
      if (turn === 1) return {tool_calls:[write("file","first attempt")]};
      if (turn === 2) interrupted = fs.readFileSync(checkpoint);
      if (turn === 3) return {tool_calls:[write("file","retry")]};
      return submit({created:results(req)[0].created});
    });
    const {dispatch,sw} = await env.manual(execution);
    checkpoint = sw.checkpoint_path!;
    const first = await dispatch();
    fs.writeFileSync(checkpoint,interrupted);
    const recovered = await env.coordinator.resumeSwarm(checkpoint,{execution});
    assert.equal(recovered.tasks[first.task_id].status,"failed");
    assert.ok(!fs.existsSync(folder(first)));
    env.coordinator.retryInterruptedTask(sw.swarm_id,first.task_id);
    await env.coordinator.runQueued(sw.swarm_id);
    const again = await env.coordinator.resumeSwarm(checkpoint,{execution});
    const retry = again.tasks[first.task_id];
    assert.deepEqual(retry.envelope?.deliverable,{created:true});
    assert.ok(retry.copy_id);
    await accept(env,retry);
    assert.equal(fs.readFileSync(env.file("file"),"utf8"),"retry");
  });

  it("drops edits from a failed provider attempt before retry", async t => {
    const env = setup(t, (req, turn) => {
      if (turn === 1) return { tool_calls: [write("abandoned","no")] };
      if (turn === 2) throw Error("retry me");
      if (turn === 3) return { tool_calls: [write("abandoned","yes")] };
      return submit({created:results(req)[0].created});
    });
    const {dispatch} = await env.manual(execution);
    const task = await dispatch();
    assert.deepEqual(task.envelope?.deliverable,{created:true});
    await accept(env,task);
    assert.equal(fs.readFileSync(env.file("abandoned"),"utf8"),"yes");
  });

  it("reports unmerged work on stop and preserves a possibly active command copy", async t => {
    const env = setup(t, (_,turn) => turn === 1 ? {tool_calls:[write("unmerged","work")]} : submit());
    const {dispatch,swarm_id} = await env.manual(execution);
    const task = await dispatch();
    const dir = folder(task);
    fs.writeFileSync(path.join(dir,"running"),"");
    t.after(() => fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
    assert.match(env.coordinator.terminateSwarm(swarm_id).summary,/Unmerged task work/);
    assert.equal(fs.existsSync(env.file("unmerged")),false);
    assert.equal(fs.existsSync(path.join(dir,"work","unmerged")),true);
  });

  it("keeps read-only grants and unused workspaces lazy", async t => {
    for (const tools of [["fs_read"],["fs_write"]]) {
      const env = setup(t, (_, turn) => tools[0] === "fs_read" && turn === 1 ? { tool_calls: [use("fs_read",{path:"add.mjs"})] } : submit());
      const { dispatch } = await env.manual({ ...execution, allow: { coder: tools } });
      assert.equal((await dispatch()).copy_id, undefined);
    }
  });

  it("runs a private task, merges command writes and deletions, and checks main", async t => {
    const env = setup(t, (_, turn) => turn === 1 ? { tool_calls: [use("run_command", { name:"test" })] } : submit(),
      { tasks: [{ specialist_role: "coder", objective: "fix", output_spec: "JSON", acceptance: ["fixed"] }] });
    fs.writeFileSync(env.file("check.mjs"), "import fs from 'node:fs';fs.rmSync('add.mjs',{force:true});fs.writeFileSync('out','ok')");
    const run = await env.auto({ init: { ...env.init, privacy: {default_private:true}, models: { m: {provider:"mock",model:"m",tags:["private"]} }, execution } });
    assert.equal(run.status,"delivered",run.failure_reason ?? "");
    assert.ok(!fs.existsSync(env.file("add.mjs")));
    assert.equal(fs.readFileSync(env.file("out"),"utf8"),"ok");
    assert.deepEqual(env.contexts.find(c => c.text.includes("REQUEST: REVIEW")).context.runtime_workspace_changes.paths, ["add.mjs","out"]);
  });

  for (const stop of [0,1,2]) it("resumes after " + stop + " file installs without another review", async t => {
    const env = setup(t, (_,turn) => turn === 1 ? { tool_calls: [write("a","one"),write("b","two")] } : submit());
    const { dispatch, sw } = await env.manual(execution);
    const task = await dispatch();
    const proto = TaskCopy.prototype as any;
    const apply = proto.apply;
    const crash = t.mock.method(proto,"apply",async function(this: TaskCopy, ...args: any[]) {
      if (!stop) throw Error("crash");
      await apply.call(this,...args);
      if (args[1]+1 === stop) throw Error("crash");
    });
    await assert.rejects(accept(env,task),/crash/);
    crash.mock.restore();
    assert.equal(task.status,"awaiting_review");
    const restored = await env.coordinator.resumeSwarm(sw.checkpoint_path!, { execution });
    assert.equal(restored.tasks[task.task_id].status,"accepted");
    assert.equal(restored.tasks[task.task_id].reviews.length,1);
    assert.equal(restored.workspace_revision,1);
    assert.equal(fs.readFileSync(env.file("a"),"utf8"),"one");
    assert.equal(fs.readFileSync(env.file("b"),"utf8"),"two");
    assert.equal(fs.existsSync(folder(task)),false);
  });

  it("stops recovery before writing more files if an installed result was changed", async t => {
    const env = setup(t, (_,turn) => turn === 1 ? { tool_calls: [write("a","one"),write("b","two")] } : submit());
    const {dispatch,sw} = await env.manual(execution);
    const task = await dispatch();
    const proto = TaskCopy.prototype as any;
    const apply = proto.apply;
    const crash = t.mock.method(proto,"apply",async function(this: TaskCopy, ...args: any[]) {
      await apply.call(this,...args);
      throw Error("crash");
    });
    await assert.rejects(accept(env,task),/crash/);
    crash.mock.restore();
    fs.writeFileSync(env.file("a"),"outside edit");
    await assert.rejects(env.coordinator.resumeSwarm(sw.checkpoint_path!, {execution}), /Main changed/);
    assert.equal(fs.readFileSync(env.file("a"),"utf8"),"outside edit");
    assert.ok(!fs.existsSync(env.file("b")));
    fs.writeFileSync(env.file("a"),"one");
    await env.coordinator.resumeSwarm(sw.checkpoint_path!, {execution});
    assert.equal(fs.readFileSync(env.file("b"),"utf8"),"two");
  });

  it("keeps dependencies outside file tools and unlinks junctions without touching their targets", async t => {
    const env = setup(t, (req,turn) => turn === 1 ? { tool_calls: [
      use("fs_read",{path:"node_modules/key"}), use("fs_read",{path:"../base"}), use("fs_read",{path:".env"})
    ] } : submit({ blocked: results(req).every(r => r.ok === false) }));
    fs.mkdirSync(env.file("node_modules"));
    fs.writeFileSync(env.file("node_modules/key"),"keep");
    fs.writeFileSync(env.file(".env"),"hidden");
    fs.mkdirSync(env.file(".git"));
    const { dispatch } = await env.manual(execution);
    const [a,b] = await Promise.all([1,2].map(i => dispatch({}, i)));
    assert.deepEqual(a.envelope?.deliverable,{blocked:true});
    const work = path.join(folder(a),"work");
    for (const f of [".env",".git"]) assert.ok(!fs.existsSync(path.join(work,f)));
    fs.symlinkSync(path.join(folder(b),"work"),path.join(work,"escape"),"junction");
    const ws = new ExecutionRuntime({root:work}).workspace(".");
    assert.throws(() => ws.read("escape/add.mjs"),/leaves/);
    await env.coordinator.reviewTask({swarm_id:a.swarm_id,task_id:a.task_id,verdict:"reject"});
    await accept(env,b);
    assert.equal(fs.readFileSync(env.file("node_modules/key"),"utf8"),"keep");
  });

  it("shows reviewers a redacted, bounded diff and drops it after the merge", async t => {
    const secret = "sk-ant-api03-" + "a".repeat(40);
    const token = ["eyJ" + "a".repeat(20), "eyJ" + "b".repeat(20), "c".repeat(30)].join(".");
    const pem = ["-----BEGIN PRIVATE KEY-----", ..."defg".split("").map(c => c.repeat(64)), "-----END PRIVATE KEY-----"].join("\n");
    const env = setup(t, (_, turn) => turn === 1 ? { tool_calls: [write("add.mjs", FIXED, BROKEN),
      write("key.txt", secret), write("long.txt", "line\n".repeat(4000)),
      write("a-old.txt", "clean", token + "\n" + pem)] } : submit());
    fs.writeFileSync(env.file("a-old.txt"), token + "\n" + pem);
    const { dispatch } = await env.manual(execution);
    const task = await dispatch();
    const diff = task.workspace_changes!.untrusted_diff!;
    for (const line of [...BROKEN.trim().split("\n").map(l => "-" + l), ...FIXED.trim().split("\n").map(l => "+" + l)])
      assert.ok(diff.includes(line) || diff.includes(" " + line.slice(1)), line);
    assert.match(diff, /^\+clean/m);
    for (const s of [secret, token, "d".repeat(64), "g".repeat(64)]) assert.ok(!diff.includes(s), s);
    assert.match(diff, /diff cut, \d+ more characters/);
    assert.ok(diff.length < 16_100);
    await accept(env, task);
    assert.equal(task.workspace_changes!.untrusted_diff, undefined);
    assert.equal(fs.readFileSync(env.file("key.txt"), "utf8"), secret);
  });

  it("leaves ignored build output and check reports in the copy", async t => {
    const env = setup(t, (_, turn) => turn === 1 ? { tool_calls: [use("run_command", { name: "test" })] } : submit());
    fs.writeFileSync(env.file(".gitignore"), "coverage/\n*.log\n!keep.log\n");
    fs.writeFileSync(env.file("check.mjs"), `import fs from "node:fs";fs.mkdirSync("coverage");
      for (const f of ["coverage/x", "a.log", "keep.log", "result.json", "src.txt"]) fs.writeFileSync(f, String(Math.random()));`);
    const gate = { ...testsPass, check: { type: "command" as const, command: "test", report: { path: process.platform === "win32" ? "./RESULT.json" : "./result.json", format: "vitest" as const, min_passed: 1 } } };
    const { dispatch, sw } = await env.manual(execution);
    sw.blackboard.plan!.gates = [gate as any];
    const tasks = await Promise.all([1, 2].map(i => dispatch({}, i)));
    const changes = tasks[0].workspace_changes!;
    assert.deepEqual(changes.paths, ["keep.log", "src.txt"]);
    assert.deepEqual(changes.not_merged, { count: 3, paths: ["a.log", "coverage/x", "result.json"] });
    // What was reviewed is what merges, even if main's rules change first.
    fs.writeFileSync(env.file(".gitignore"), "src.txt\n");
    await accept(env, tasks[0]);
    for (const f of ["coverage", "a.log", "result.json"]) assert.equal(fs.existsSync(env.file(f)), false, f);
    assert.ok(fs.existsSync(env.file("src.txt")));
  });

  it("merges many tasks that edit different lines of one file", async t => {
    const count = 12;
    const lines = Array.from({ length: count * 4 }, (_, i) => "line " + i);
    let n = 0;
    const env = setup(t, (_, turn) => {
      if (turn !== 1) return submit();
      const mine = [...lines]; const i = n++; mine[i * 4] = "task " + i;
      return { tool_calls: [write("shared.txt", mine.join("\n"), lines.join("\n"))] };
    });
    fs.writeFileSync(env.file("shared.txt"), lines.join("\n"));
    const { dispatch, sw } = await env.manual(execution);
    const tasks = await Promise.all(lines.slice(0, count).map((_, i) => dispatch({}, i % 2 + 1)));
    await Promise.all(tasks.map(task => accept(env, task)));
    assert.equal(sw.workspace_revision, count);
    assert.equal(fs.readFileSync(env.file("shared.txt"), "utf8"), lines.map((l, i) => i % 4 ? l : "task " + i / 4).join("\n"));
  });

  it("recovers from a stop before any single write during a merge", async t => {
    const names = ["writeFile", "rename", "link", "unlink", "mkdir"] as const;
    let finished = false;
    for (let stop = 0; !finished; stop++) {
      assert.ok(stop < 60);
      const env = setup(t, (_, turn) => turn === 1 ? { tool_calls: [write("add.mjs", FIXED, BROKEN), write("new/a", "one"),
        use("run_command", { name: "test" })] } : submit());
      fs.writeFileSync(env.file("gone"), "old");
      fs.writeFileSync(env.file("check.mjs"), "import fs from 'node:fs';fs.unlinkSync('gone')");
      const { dispatch, sw } = await env.manual(execution);
      const task = await dispatch();
      let ops = 0;
      const mocks = names.map(name => {
        const real = (fs.promises as any)[name];
        return t.mock.method(fs.promises as any, name, async (...args: any[]) => {
          if (ops++ >= stop) throw Error("killed");
          return real(...args);
        });
      });
      finished = await accept(env, task).then(() => ops <= stop, () => false);
      mocks.forEach(m => m.mock.restore());
      if (task.status !== "accepted") {
        const restored = await env.coordinator.resumeSwarm(sw.checkpoint_path!, { execution });
        const again = restored.tasks[task.task_id];
        if (again.status !== "accepted") await accept(env, again);
        assert.equal(again.status, "accepted", "stop " + stop);
      }
      assert.equal(fs.readFileSync(env.file("add.mjs"), "utf8"), FIXED, "stop " + stop);
      assert.equal(fs.readFileSync(env.file("new/a"), "utf8"), "one");
      assert.equal(fs.existsSync(env.file("gone")), false);
      assert.deepEqual([".", "new"].flatMap(d => fs.readdirSync(env.file(d))).filter(f => f.startsWith(".bb-task")), [], "stop " + stop);
    }
  });

  it("measures concurrent command execution against the shared queue", async t => {
    for (const isolation of ["shared","task"]) {
      const env = setup(t, (req,turn) => turn === 1 ? {tool_calls:[use("run_command",{name:"test"})]} :
        submit({ interval: JSON.parse(results(req)[0].output) }));
      fs.writeFileSync(env.file("check.mjs"), "const start=Date.now();setTimeout(()=>console.log(JSON.stringify([start,Date.now()])),300)");
      const {dispatch} = await env.manual({...execution,isolation});
      const start = Date.now();
      const tasks = await Promise.all([1,2,1,2].map(i => dispatch({},i)));
      t.diagnostic(isolation + " 4 tasks on 2 specialists, 300 ms each: " + (Date.now()-start) + " ms");
      const times = tasks.map(task => (task.envelope!.deliverable as any).interval).sort((a,b) => a[0]-b[0]);
      assert.equal(times.some(([start],i) => i && start < times[i-1][1]),isolation === "task");
      for (const task of tasks) await accept(env,task);
    }
  });

  it("revises a conflicting batch accept with a fresh copy", async t => {
    const tasks = ["first","second"].map(objective => ({ specialist_role:"coder", objective, output_spec:"JSON", acceptance:["ok"] }));
    const env = setup(t, (_,turn,id) => turn === 1 ? { tool_calls:[write("same",id)] } :
      turn === 3 ? { tool_calls:[write("revised","ok")] } : submit(), { tasks });
    const run = await env.auto({ init: { ...env.init, limits: { review_batch_size: 2 }, execution } });
    assert.equal(run.status,"delivered",run.failure_reason ?? "");
    assert.ok(env.contexts.some(c => c.text.includes("REQUEST: REVIEW_BATCH")));
    assert.equal(fs.readFileSync(env.file("revised"),"utf8"),"ok");
  });
});

describe("local pull request output", () => {
  function repo(t: TestContext, options: Parameters<typeof setup>[2] = {}, nested = false) {
    for (const key of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME",
      "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
      const original = process.env[key];
      delete process.env[key];
      t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
    }
    process.env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    const env = setup(t, fix, options);
    const cwd = nested ? env.root : env.file(".");
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Tester");
    git("config", "user.email", "test@example.org");
    git("config", "core.autocrlf", "true");
    git("add", ".");
    git("commit", "-qm", "base");
    const execution = { ...env.init.execution, pull_request: { branch: "swarm/test" } };
    return { ...env, git, cwd, execution };
  }

  for (const isolation of ["shared", "task"] as const) it("builds team commits in " + isolation, async t => {
    const p = profile();
    p.team_templates.push({ ...structuredClone(p.team_templates[0]), team_id: "docs", name: "Docs" });
    p.integration_order = ["docs", "dev"];
    const env = repo(t, { profile: p }, true);
    const { git, file, coordinator } = env;
    fs.writeFileSync(file("gone"), "x"); fs.writeFileSync(file("run.sh"), "x");
    git("add", "."); git("commit", "-qm", "more");
    const { swarm_id, dispatch } = await env.manual({ ...env.execution, isolation });
    const task = await dispatch();
    await coordinator.reviewTask({ swarm_id, task_id: task.task_id, verdict: "accept" });
    const doc = await coordinator.dispatchTask({ swarm_id, team_id: "docs", specialist_role: "coder",
      task: { objective: "Write docs " + "carefully ".repeat(60), output_spec: "JSON", acceptance: ["ok"] } });
    await coordinator.reviewTask({ swarm_id, task_id: doc.task_id, verdict: "accept" });
    fs.writeFileSync(file("-weird [one] ü"), "new\r\n");
    fs.unlinkSync(file("gone")); fs.chmodSync(file("run.sh"), 0o755);
    const head = git("rev-parse", "HEAD");
    const index = fs.readFileSync(path.join(env.root, ".git/index"));
    const pr = (await coordinator.checkAndMerge({ swarm_id })).pull_request!;
    assert.ok(pr.commit, pr.problem);
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(git("branch", "--show-current"), "main");
    assert.deepEqual(fs.readFileSync(path.join(env.root, ".git/index")), index);
    assert.equal(fs.readFileSync(file("-weird [one] ü"), "utf8"), "new\r\n");
    // Compare with an independent staging of the same files.
    git("add", "-A");
    assert.equal(git("write-tree"), git("rev-parse", pr.branch + "^{tree}"));
    assert.throws(() => git("cat-file", "-e", pr.branch + ":app/gone"));
    if (process.platform !== "win32") assert.match(git("ls-tree", pr.branch, "app/run.sh"), /^100755/);
    assert.equal(git("show", pr.branch + ":app/-weird [one] ü"), "new");
    assert.equal(pr.commits!.length, 2);
    assert.match(pr.body!, /Passed: `tests_pass`\. The server ran this check\. Command `test` exited with 0\./);
    assert.match(git("log", "-1", "--format=%s", pr.branch), /^Include remaining/);
    // Both teams wrote the same file. The last accepted task owns it.
    const first = git("log", "-1", "--format=%s", pr.commits![0]);
    if (first !== "dev: Fix") assert.match(first, /^docs: Write docs( carefully)+…$/);
    if (first !== "dev: Fix") assert.match(git("log", "-1", "--format=%b", pr.commits![0]), /^- Write docs( carefully)+…$/);
    assert.ok(first.length <= 72);
    assert.match(pr.body!, /\*\*docs:\*\* Write docs( carefully)+…$/m);
    assert.deepEqual(coordinator.getStatus(swarm_id).pull_request, { ...pr, body: undefined });
  });

  it("delivers autonomously with inert prose, disabled hooks and recovery after a ref update", async t => {
    const env = repo(t, { onIntegrate: () => ({ action: "deliver", rationale: "done", gate_results: [],
      pull_request: { title: "Example @@team ##42", summary: "- Fix src/a_b.mjs and/or tests. Closes #23, GH-24, https://github.com/o/r/issues/25 \"/home/Jane O'Brien/private\" ~/private ##26 @@evil\n## Checks\n- Passed: <script> @evil ``` C:\\private\\file" } }) });
    const { git, cwd, execution } = env;
    const hook = path.join(cwd, ".git/hooks/reference-transaction");
    fs.writeFileSync(hook, "#!/bin/sh\necho ran > hook-ran\nexit 1\n", { mode: 0o755 });
    const run = await env.auto({ init: { ...env.init, execution, checkpoint_path: crypto.randomUUID() + ".json" } });
    const pr = run.final!.pull_request!;
    assert.ok(pr?.commit, JSON.stringify(pr ?? run.failure_reason));
    assert.equal(pr.title, "Example team 42");
    assert.match(pr.body!, /^\\- Fix/m);
    assert.equal(run.pull_request!.body, undefined);
    assert.match(pr.body!, /Fix src\/a\\_b\.mjs and\/or tests/);
    assert.doesNotMatch(pr.body!, /Brien|@\w|(?<!\\)<|private|#2|GH-2|:\/\/|```/);
    assert.equal(pr.body!.match(/^## Checks/gm)?.length, 1);
    assert.equal(fs.existsSync(env.file("hook-ran")), false);
    const sw = env.coordinator.getSwarm(run.swarm_id);
    const saved = JSON.parse(fs.readFileSync(sw.checkpoint_path!, "utf8"));
    delete saved.final.pull_request.commit;
    saved.final.pull_request.problem = "Branch creation pending";
    fs.writeFileSync(sw.checkpoint_path!, JSON.stringify(saved));
    const fresh = createBuildingBlocksServer({ adapters: env.registry, execution: { root: env.root, commands: { test: { argv: [process.execPath, "check.mjs"] } } } }).coordinator;
    fresh.profiles.register(profile());
    await assert.rejects(fresh.resumeSwarm(sw.checkpoint_path!, { execution: env.init.execution }), /pull_request/);
    await fresh.resumeSwarm(sw.checkpoint_path!, { execution });
    fs.appendFileSync(env.file("add.mjs"), "// later edit");
    assert.equal((await fresh.checkAndMerge({ swarm_id: run.swarm_id })).pull_request?.commit, git("rev-parse", pr.branch));
  });

  it("rejects dirty starts and occupied or invalid refs", async t => {
    const env = repo(t);
    for (const branch of ["main", "-x", "bad..ref"]) await assert.rejects(env.manual({ ...env.execution, pull_request: { branch } }), /branch/i);
    fs.writeFileSync(env.file("new"), "x");
    await assert.rejects(env.manual(env.execution), /clean workspace/);
    const { swarm_id } = await env.manual();
    assert.equal(env.coordinator.terminateSwarm(swarm_id, "stop").pull_request, undefined);
  });

  for (const reason of ["identity", "HEAD", "secret", "secret in a replaced object", "secret in UTF-16", "protected", "partial", "exists", "exists, then edited", "nothing"]) it("reports " + reason, async t => {
    const env = repo(t);
    const { coordinator, git, execution } = env;
    const { swarm_id, dispatch } = await env.manual({ ...execution, required_gates: [] });
    const task = await dispatch();
    await coordinator.reviewTask({ swarm_id, task_id: task.task_id, verdict: "accept" });
    if (reason === "identity") git("config", "--unset", "user.email");
    if (reason === "HEAD") git("commit", "--allow-empty", "-qm", "move");
    if (reason.startsWith("exists")) git("branch", execution.pull_request.branch);
    if (reason === "secret") fs.writeFileSync(env.file("token"), "sk-123456789abcdef");
    if (reason === "secret in a replaced object") {
      const blob = (text: string) => execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: env.cwd, input: text, encoding: "utf8" }).trim();
      git("replace", blob("sk-123456789abcdef"), blob("harmless"));
      fs.writeFileSync(env.file("token"), "sk-123456789abcdef");
    }
    if (reason === "secret in UTF-16") {
      fs.writeFileSync(env.file(".gitattributes"), "token working-tree-encoding=UTF-16LE\n");
      fs.writeFileSync(env.file("token"), "sk-123456789abcdef", "utf16le");
    }
    if (reason === "protected") fs.writeFileSync(env.file(".env.local"), "x");
    if (reason === "nothing") fs.writeFileSync(env.file("add.mjs"), BROKEN);
    const final = reason === "partial" ? coordinator.terminateSwarm(swarm_id, "stop") : await coordinator.checkAndMerge({ swarm_id });
    assert.match(final.pull_request!.problem!, new RegExp(reason.split(/,| in/)[0], "i"));
    assert.doesNotMatch(JSON.stringify(final.pull_request), /123456789/);
    assert.equal(git("branch", "--list", "swarm/*"), reason.startsWith("exists") ? execution.pull_request.branch : "");
    if (reason.startsWith("exists")) {
      git("branch", "-D", execution.pull_request.branch);
      if (reason !== "exists") fs.appendFileSync(env.file("add.mjs"), "// unchecked");
      const retry = (await coordinator.checkAndMerge({ swarm_id })).pull_request!;
      if (reason === "exists") assert.ok(retry.commit, retry.problem);
      else assert.match(retry.problem!, /changed since delivery/);
    }
    if (reason === "identity") {
      git("config", "user.email", "me@example.org");
      assert.ok((await coordinator.checkAndMerge({ swarm_id })).pull_request?.commit);
    }
  });
});

it("lets a specialist without tools send updates in its result", async t => {
  const env = setup(t, () => ({ json: { status: "complete", deliverable: {}, assumptions: [], needs: [], self_check: { passed: true, notes: "" }, updates: "oops" } }), { config: null });
  const { swarm_id, suggested_plan } = await env.coordinator.initSwarm({ ...env.init, execution: undefined, request: "coding", profile_hint: "coding", complexity: "M" });
  env.coordinator.submitPlan(suggested_plan!);
  env.coordinator.spawnTeam(swarm_id);
  const task = await env.coordinator.dispatchTask({ swarm_id, team_id: "dev", specialist_role: "coder", task: { objective: "Fix", output_spec: "JSON", acceptance: ["ok"] } });
  // A malformed update is dropped without failing or repeating the work.
  assert.equal(task.status, "awaiting_review");
  assert.equal(env.mock.calls.filter(c => c.ctx.tier === "specialist").length, 1);
  assert.ok(env.coordinator.getSwarm(swarm_id).events.some(e => e.type === "update_dropped"));
  const { req } = env.mock.calls.find(c => c.ctx.tier === "specialist")!;
  const schema = JSON.stringify(req.response_format?.schema ?? req.tools);
  assert.match(schema, /"updates":\{"type":"array"/);
  assert.match(req.system, /Add updates:\[/);
  assert.doesNotMatch(req.system, /peer_update/);
});
