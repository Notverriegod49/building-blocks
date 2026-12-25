import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { InvalidDecision } from "../src/decision-errors.js";
import { reviewChange, reviewerId, type ChangeReview } from "../src/swarm/change-review.js";
import { panelRecord } from "../src/viewer/panel.js";
import { processView } from "../src/viewer/process.js";
import { WatchedRuns } from "../src/viewer/watch.js";
import type { SwarmRecord } from "../src/types.js";

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
const started = (trace_id: string, agent_id: string, extra = {}, s = 5) =>
  ({ event_id: trace_id, type: "model_call_started", timestamp: at(s), payload: { trace_id, agent_id, alias: "neon", attempt: 1, ...extra } });

function record(): any {
  const task = (id: string, status: string) => ({ task_id: id, agent_id: "maker_" + id, team_id: "core", status, reviews: [], spec: { objective: "Build " + id } });
  return {
    swarm_id: "sw_test", request: "Build it", phase: "REVIEW",
    config: { models: { opus: { provider: "claude_code", model: "opus" }, neon: { provider: "google", model: "neon" } } },
    orchestrator: { agent_id: "orch", title: "Tech lead", status: "idle" },
    teams: { core: { team_id: "core", name: "Core", lead: { agent_id: "lead", title: "Core lead" },
      specialists: [{ agent_id: "maker_a", title: "Maker A" }, { agent_id: "maker_b", title: "Maker B" }] } },
    tasks: { a: task("a", "accepted"), b: task("b", "accepted") },
    blackboard: { plan: { gates: [{ gate_id: "suite" }] }, messages: [], kv: { autonomy: { version: 1, status: "running", decision_attempts: {},
      change_review: { passes: ["security"], cache: {}, findings: [], replacements: {}, skipped: [], omitted: 0, complete: false, layout: {},
        reviewers: { change_reviewer_1: "security", change_reviewer_old: "security" },
        parts: [
          { pass: "team", files: ["a.ts"], task_ids: ["a"], status: "done", findings: 0, blocking: 0, reviewer: "change_reviewer_0", finished_at: at(4) },
          { pass: "security", files: ["a.ts", "b.ts"], task_ids: ["a", "b"], status: "reading", findings: 0, blocking: 0, reviewer: "change_reviewer_1" },
        ] } } } },
    events: [started("t1", "change_reviewer_1")], call_logs: [], artifacts: {}, updates: [],
  };
}
const stage = (sw: unknown, id: string) => processView(sw).stages.find(s => s.id === id)!;

describe("What the viewer says is happening", () => {
  it("shows who reads what in the combined review", () => {
    const view = processView(record());
    assert.deepEqual(view.working.map(({ id, title, doing, model }) => ({ id, title, doing, model })),
      [{ id: "review:security", title: "Security review", doing: "Reading a.ts and 1 more", model: "neon" }]);
    assert.deepEqual(view.stages.map(s => [s.id, s.state, s.done, s.total]), [
      ["plan", "done", 1, 1], ["build", "done", 2, 2], ["tasks", "done", 2, 2], ["change", "active", 1, 2], ["checks", "waiting", 0, 1], ["deliver", "waiting", 0, 1]]);
    assert.equal(view.nodes.change_reviewer_old, "review:security");
    assert.equal(view.reviewers.find(r => r.pass === "team")!.state, "done");
  });

  it("shows findings that block delivery, and files nobody read", () => {
    const sw = record(), review = sw.blackboard.kv.autonomy.change_review;
    sw.events = [];
    review.parts[1].status = "done";
    review.omitted = 2;
    review.findings = [{ pass: "security", task_id: "a", file: "a.ts", line: 1, severity: "minor", claim: "small" },
      { pass: "security", task_id: "b", file: "b.ts", line: 2, severity: "major", claim: "big" }];
    const view = processView(sw);
    assert.deepEqual(view.findings.map(f => f.claim), ["big", "small"]);
    assert.equal(stage(sw, "change").state, "bad");
    assert.equal(stage(sw, "change").detail, "1 to fix, 2 not reviewed");
  });

  it("names task reviews, tool work and running checks", () => {
    const sw = record();
    sw.tasks.a.status = "awaiting_review";
    sw.tasks.b.status = "running";
    sw.tasks.b.resolved_alias = "opus";
    sw.blackboard.kv.autonomy.decision_attempts = { [JSON.stringify(["lead", "REVIEW", "a"])]: { count: 1 } };
    sw.events = [started("t2", "lead"), { type: "gate_check_started", timestamp: at(6), payload: { gates: ["suite"] } }];
    assert.deepEqual(processView(sw).working.map(w => [w.id, w.doing, w.model]),
      [["review:tasks", "Reviewing: Build a", "neon"], ["maker_b", "Build b", "opus"], ["review:checks", "Running suite", undefined]]);
    sw.events.push({ type: "gate_checked", timestamp: at(7), payload: { gate_id: "suite" } });
    assert.ok(!processView(sw).working.some(w => w.id === "review:checks"));
  });

  it("never shows work in a run that ended, stopped or lost its server", () => {
    const calls = (change: (sw: any) => void) => { const sw = record(); change(sw); return processView(sw).working.length; };
    assert.equal(calls(() => {}), 1);
    assert.equal(calls(sw => { sw.phase = "TERMINATED"; }), 0);
    assert.equal(calls(sw => { sw.blackboard.kv.autonomy.status = "failed"; }), 0);
    assert.equal(calls(sw => { sw.not_running = true; }), 0);
    assert.equal(calls(sw => { sw.call_logs.push({ trace_id: "t1", alias: "neon", attempt: 1, agent_id: "change_reviewer_1" }); }), 0);
    // A call that was open when the server stopped.
    assert.equal(calls(sw => { sw.events.push({ type: "swarm_recovered", timestamp: at(9), payload: {} }); }), 0);
    const sw = record();
    sw.not_running = true;
    assert.equal(stage(sw, "deliver").detail, "Not running");
    assert.equal(processView(record()).parts[1].status, "reading");
    assert.equal(processView(sw).parts[1].status, "waiting");
    assert.equal(sw.blackboard.kv.autonomy.change_review.parts[1].status, "reading", "the record itself stays as it is");
    const checks = record();
    checks.events = [{ type: "gate_check_started", timestamp: at(6), payload: { gates: ["suite"] } }];
    assert.equal(processView(checks).working[0].id, "review:checks");
    for (const type of ["gate_check_stopped", "swarm_recovered"]) {
      assert.deepEqual(processView({ ...checks, events: [...checks.events, { type, timestamp: at(7), payload: {} }] }).working, []);
    }
  });

  it("shows a fallback model's call after the first model failed", () => {
    const sw = record();
    sw.call_logs = [{ trace_id: "t1", alias: "neon", attempt: 1, agent_id: "change_reviewer_1", error: {} }];
    sw.events.push(started("t1", "change_reviewer_1", { alias: "opus" }));
    assert.deepEqual(processView(sw).working.map(w => w.model), ["opus"]);
  });

  it("does not call a gate failed while it waits for the user", () => {
    const sw = record(), auto = sw.blackboard.kv.autonomy;
    sw.events = [];
    sw.blackboard.plan.gates = [{ gate_id: "ship", requires_human: true }];
    Object.assign(auto, { status: "awaiting_human", human_gates: {}, last_gate_results: [{ gate_id: "ship", passed: false }] });
    assert.deepEqual([stage(sw, "checks").state, stage(sw, "checks").detail], ["waiting", undefined]);
    sw.gate_evidence = { ship: { passed: true } };
    assert.equal(stage(sw, "checks").done, 0, "a passed check still needs the answer");
    sw.gate_evidence = { ship: { passed: false } };
    assert.equal(stage(sw, "checks").detail, "1 failed");
    delete sw.gate_evidence;
    auto.human_gates.ship = { passed: false };
    assert.equal(stage(sw, "checks").detail, "1 failed");
  });

  it("keeps reviews in the chat panel when many specialists work", () => {
    const sw = record();
    for (let i = 0; i < 60; i++) sw.events.unshift(started("m" + i, "maker_a", { task_id: "a" }));
    const { working, working_total } = (panelRecord(sw as SwarmRecord) as any).process;
    assert.deepEqual([working.length, working[0].id, working_total], [40, "review:security", 61]);
  });

  it("does not call unchecked gates of a stopped run failed", () => {
    const sw = record();
    sw.phase = "TERMINATED";
    sw.final = { status: "partial_terminated", gate_results: [{ gate_id: "suite", passed: false }] };
    assert.equal(stage(sw, "checks").detail, undefined);
  });

  it("reads older and partial checkpoints", () => {
    assert.doesNotThrow(() => processView({ teams: {}, blackboard: {} }));
    const sw = record(), review = sw.blackboard.kv.autonomy.change_review;
    delete review.parts;
    delete review.reviewers;
    review.layout = { "team:core": [["a.ts"]], change: [["a.ts"], ["b.ts"]] };
    review.cache = { k1: [], "k1-confirmed": [], k2: [] };
    sw.call_logs = [{ trace_id: "t0", attempt: 1, agent_id: "change_reviewer_9", alias: "neon", provider: "google", model_used: "neon" }];
    const view = processView(sw);
    const change = view.reviewers.find(r => r.pass === "change")!;
    assert.deepEqual([change.done, change.total, change.model, change.working], [2, 3, "neon", 1]);
    assert.equal(view.nodes.change_reviewer_9, "review:change");
  });

  it("draws reviewers next to the teams, in the page and the panel", async () => {
    const { graph } = await import("../viewer/graph.js" as string);
    const { strip } = await import("../viewer/process.js" as string);
    const sw = record();
    sw.blackboard.kv.autonomy.change_review.parts[0].files = ["<img>.ts"];
    for (const process of [processView(sw), (panelRecord(sw as SwarmRecord) as any).process]) {
      const drawn = graph(sw, process);
      const node = drawn.nodes.find((n: any) => n.id === "review:security");
      assert.deepEqual([node.tier, node.state.label, node.model], [3, "Working", "neon"]);
      assert.ok(drawn.events.some((e: any) => e.type === "Combined review" && e.from === "review:team" && /nothing found/.test(e.text)));
      const text = JSON.stringify(strip(process));
      assert.match(text, /Security review.*Reading a\.ts/);
      assert.match(text, /"Combined review"\],\["span",\{\},"1\/2"/);
    }
    const edges = graph(sw, processView(sw)).edges.filter((e: any) => e.to === "review:security").map((e: any) => e.from);
    assert.deepEqual(edges, ["maker_a", "maker_b"]);
  });

  it("keeps found problems visible when a run is stopped from outside", async () => {
    const { asStopped } = await import("../viewer/process.js" as string);
    const states = (blocked: boolean) => {
      const sw = record();
      if (blocked) sw.blackboard.kv.autonomy.change_review.findings = [{ pass: "security", task_id: "a", file: "a.ts", line: 1, severity: "major", claim: "big" }];
      const view = processView(sw), after = asStopped(view);
      assert.deepEqual([view.stages[3].state, view.parts[1].status, after.parts[1].status, after.working.length], ["active", "reading", "waiting", 0]);
      return [after.stages[3].state, after.reviewers.find((r: any) => r.pass === "security").state, after.stages.at(-1).detail];
    };
    assert.deepEqual(states(true), ["bad", "bad", "Stopped"]);
    assert.deepEqual(states(false), ["waiting", "waiting", "Stopped"]);
  });

  it("records each part of the combined review as it runs", async () => {
    const sw = { blackboard: { contracts: {} }, tasks: { t: { task_id: "t", status: "accepted", team_id: "a",
      envelope: { deliverable: { path: "a.ts", source: "wrong()" } } } } } as unknown as SwarmRecord;
    const state: ChangeReview = { passes: ["security"], cache: {}, findings: [], replacements: {}, complete: false, skipped: [], omitted: 0 };
    const seen: string[] = [];
    const row = { file: "a.ts", line: 1, severity: "major" as const, evidence: "wrong()", claim: "bad", suggested_fix: "fix", pass: "security" as const, task_id: "" };
    await reviewChange(sw, state, undefined, async (prompt, _schema, key) => {
      const part = state.parts!.find(p => p.reviewer === reviewerId(key))!;
      seen.push(`${part.pass}:${part.status}`);
      if (part.pass === "team") throw new InvalidDecision("no answer");
      return prompt.includes("Try to refute") ? { findings: [], confirmed: [0] } : { findings: [row], confirmed: [] };
    }, () => {});
    assert.deepEqual(seen.sort(), ["security:checking", "security:reading", "team:reading"]);
    assert.deepEqual(state.parts!.map(p => [p.pass, p.status, p.blocking, p.task_ids]), [["team", "failed", 0, ["t"]], ["security", "done", 1, ["t"]]]);
    assert.ok(state.parts!.every(p => p.finished_at));
    assert.deepEqual(Object.values(state.reviewers!).sort(), ["security", "team"]);
  });
});

describe("Watching a swarm that another process runs", () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "bb-watch-"));
  const lock = (file: string, pid: number) => fs.writeFileSync(file + ".lock", JSON.stringify({ pid, hostname: os.hostname(), token: "t", acquired_at: at(0) }));
  const until = async (test: () => boolean) => { for (let i = 0; !test(); i++) { assert.ok(i < 300, "timed out"); await new Promise(r => setTimeout(r, 10)); } };

  it("follows the file and notices when its process ends", async () => {
    const folder = dir(), file = path.join(folder, "run.json");
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const changed: string[] = [];
    const watched = new WatchedRuns(id => changed.push(id), 20);
    try {
      const sw = record();
      fs.writeFileSync(file, JSON.stringify(sw));
      lock(file, other.pid!);
      const before = fs.readdirSync(folder);
      await watched.add(file, () => false);
      assert.equal(processView(watched.get("sw_test")).working.length, 1);
      sw.phase = "FINAL_GATE";
      fs.writeFileSync(file, JSON.stringify(sw) + " ");
      await until(() => watched.get("sw_test").phase === "FINAL_GATE");
      // A half-written file and another swarm's file leave the last state in place.
      fs.writeFileSync(file, '{"swarm_id":');
      fs.writeFileSync(file, JSON.stringify({ ...sw, swarm_id: "sw_other", phase: "PLAN" }));
      await until(() => processView(watched.get("sw_test")).not_running === true);
      assert.deepEqual([watched.ids(), watched.get("sw_test").phase], [["sw_test"], "FINAL_GATE"]);
      fs.writeFileSync(file, JSON.stringify(sw));
      await until(() => !processView(watched.get("sw_test")).not_running);
      // The process dies in the middle of a write.
      fs.writeFileSync(file, '{"swarm_id":');
      other.kill();
      await until(() => processView(watched.get("sw_test")).not_running === true);
      assert.deepEqual(fs.readdirSync(folder), before);
      assert.ok(changed.length >= 3);
    } finally { other.kill(); watched.close(); fs.rmSync(folder, { recursive: true, force: true }); }
  });

  it("lets go of a swarm this server takes over, and of everything on close", async () => {
    const folder = dir(), file = path.join(folder, "run.json"), changed: string[] = [];
    fs.writeFileSync(file, JSON.stringify(record()));
    let taken = false;
    const watched = new WatchedRuns(id => changed.push(id), 20);
    try {
      await watched.add(file, () => taken);
      taken = true;
      await until(() => !watched.has("sw_test"));
      taken = false;
      const adding = watched.add(file, () => taken);
      watched.close();
      await assert.rejects(adding, /shutting down/);
      assert.deepEqual([watched.ids(), changed], [[], ["sw_test"]]);
    } finally { watched.close(); fs.rmSync(folder, { recursive: true, force: true }); }
  });

  it("refuses paths that are no local checkpoint, without quoting them", async () => {
    const folder = dir(), watched = new WatchedRuns(() => {});
    const file = (name: string, text: string) => { fs.writeFileSync(path.join(folder, name), text); return path.join(folder, name); };
    try {
      await assert.rejects(watched.add("\\\\host\\share\\run.json", () => false), /on this computer/);
      await assert.rejects(watched.add("//host/share/run.json", () => false), /on this computer/);
      await assert.rejects(watched.add("run.json", () => false), /absolute path/);
      await assert.rejects(watched.add(path.join(folder, "missing.json"), () => false), /No checkpoint/);
      await assert.rejects(watched.add(file("a.txt", "{}"), () => false), /absolute path/);
      for (const text of ['{"token":"PRIVATE_TEXT"}', JSON.stringify({ ...record(), swarm_id: "PRIVATE_TEXT with spaces" }), "PRIVATE_TEXT", "null", "[]"]) {
        await assert.rejects(watched.add(file("b.json", text), () => false), (e: Error) => /checkpoint/.test(e.message) && !/PRIVATE_TEXT/.test(e.message));
      }
      await assert.rejects(watched.add(file("c.json", JSON.stringify(record())), () => true), /runs that swarm itself/);
      assert.deepEqual(watched.ids(), []);
    } finally { watched.close(); fs.rmSync(folder, { recursive: true, force: true }); }
  });

  it("puts the swarm in this server's viewer and chat panel", async () => {
    const folder = dir(), file = path.join(folder, "run.json");
    fs.writeFileSync(file, JSON.stringify(record()));
    lock(file, spawnSync(process.execPath, ["-e", ""]).pid);
    const { server, coordinator } = createBuildingBlocksServer({ viewer: { mode: "link", log: () => {} } });
    const client = new Client({ name: "watch-test", version: "1" });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await server.connect(far);
    await client.connect(near);
    try {
      assert.match(client.getInstructions()!, /swarm_watch/);
      const res = await client.callTool({ name: "swarm_watch", arguments: { checkpoint_path: file } }) as { content: { text: string }[] };
      const { swarm_id, viewer_url } = JSON.parse(res.content[0].text);
      const page = await (await fetch(`${viewer_url}run?id=${swarm_id}`)).json() as any;
      assert.equal(page.run.process.not_running, true);
      const live = JSON.parse(((await client.readResource({ uri: `swarm://${swarm_id}/live/-1` })).contents[0] as { text: string }).text);
      assert.equal(live.run.process.stages.length, 6);
      // Once this server has the swarm itself, its own record is shown.
      (coordinator as any).swarms.set(swarm_id, { ...record(), request: "Resumed here" });
      const own = await (await fetch(`${viewer_url}run?id=${swarm_id}`)).json() as any;
      (coordinator as any).onChange(swarm_id);
      const after = await (await fetch(`${viewer_url}run?id=${swarm_id}`)).json() as any;
      assert.deepEqual([own.run.request, after.run.request], ["Build it", "Resumed here"]);
    } finally { await client.close(); fs.rmSync(folder, { recursive: true, force: true }); }
    const plain = createBuildingBlocksServer({});
    const [a, b] = InMemoryTransport.createLinkedPair();
    const other = new Client({ name: "watch-test", version: "1" });
    await plain.server.connect(b);
    await other.connect(a);
    try {
      assert.equal(other.getInstructions(), undefined);
      assert.ok(!(await other.listTools()).tools.some(tool => tool.name === "swarm_watch"));
    } finally { await other.close(); }
  });
});
