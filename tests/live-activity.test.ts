import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { MockAdapter } from "../src/adapters/mock.js";
import { createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { SwarmCoordinator } from "../src/swarm/coordinator.js";
import type { Activity } from "../src/swarm/activity.js";
import { SwarmAdapterError, type SwarmRecord } from "../src/types.js";
import { applyPatch, DeltaRecord } from "../src/viewer/delta.js";
import { LiveViewer, viewerRecord } from "../src/viewer/live.js";
import { processView } from "../src/viewer/process.js";

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();

describe("Record deltas", () => {
  it("rebuild the same record after any mix of changes", () => {
    // A small repeatable generator, so a failure can be run again.
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const record: any = { phase: "PLAN", tasks: {}, events: [], blackboard: { messages: [], decisions: [] }, process: { working: [] } };
    const server = new DeltaRecord();
    const pages: Array<{ version: number; run: any }> = [];
    for (let version = 1; version <= 300; version++) {
      for (let i = random(4); i >= 0; i--) {
        const id = "t" + random(12);
        [
          () => { record.tasks[id] = { status: random(5), note: random(2) ? undefined : "x" }; },
          () => { delete record.tasks[id]; },
          () => { record.events.push({ n: version, maybe: undefined }); },
          () => { record.blackboard.messages.push({ body: "m" + version }); },
          () => { const m = record.blackboard.messages[random(record.blackboard.messages.length || 1)]; if (m) m.consumed_by = id; },
          () => { record.blackboard.messages.splice(random(3), random(2)); },
          () => { record.phase = "P" + random(3); },
          () => { if (random(2)) record.final = { status: version }; else delete record.final; },
          () => { record.process = random(3) ? { working: [id], stages: [version] } : null; },
        ][random(9)]();
      }
      server.update(version, record);
      const expected = JSON.parse(JSON.stringify(record));
      assert.deepEqual(JSON.parse(server.full()), expected);
      // Pages that fall behind by different amounts all catch up.
      for (const page of pages) if (random(3) === 0) {
        page.run = applyPatch(page.run, JSON.parse(server.since(page.version)));
        page.version = version;
        assert.deepEqual(page.run, expected);
      }
      if (version % 25 === 1) pages.push({ version, run: JSON.parse(server.full()) });
    }
  });

  it("send only the changed item, and never touch a prototype", () => {
    const record: any = { tasks: { a: { s: 1 }, b: { s: 1 } }, events: [{ n: 1 }], request: "x".repeat(1000) };
    const server = new DeltaRecord();
    server.update(1, record);
    record.tasks.b.s = 2;
    record.events.push({ n: 2 });
    server.update(2, record);
    assert.deepEqual(JSON.parse(server.since(1)), { "+": { tasks: { "+": { b: { "=": { s: 2 } } } }, events: { "+": { 1: { "=": { n: 2 } } } } } });
    assert.deepEqual(JSON.parse(server.since(2)), { "+": {} });
    const hostile = JSON.parse('{"tasks":{"__proto__":{"polluted":true}}}');
    server.update(3, hostile);
    assert.doesNotMatch(server.full(), /polluted/);
    applyPatch({}, JSON.parse('{"+":{"__proto__":{"+":{"polluted":{"=":true}}}}}'));
    assert.equal(({} as any).polluted, undefined);
  });

  it("reach a page that asks since a version, and give any other page the whole record", async () => {
    const sw = { swarm_id: "a", request: "A", phase: "PLAN", config: { models: {} }, teams: {}, tasks: {}, artifacts: {}, events: [], call_logs: [],
      blackboard: { decisions: [], issues: [], messages: [], kv: {} } } as unknown as SwarmRecord;
    const viewer = new LiveViewer({ getSwarm: () => sw, listSwarms: () => ["a"] }, { mode: "link", log: () => {} });
    try {
      viewer.changed("a");
      const url = await viewer.url();
      const get = async (since?: string) => (await fetch(`${url}run?id=a${since === undefined ? "" : `&since=${since}`}`)).json() as any;
      const first = await get();
      assert.equal(first.run.phase, "PLAN");
      sw.phase = "EXECUTE";
      viewer.changed("a");
      const next = await get(String(first.version));
      assert.equal(next.run, undefined);
      assert.deepEqual(next.patch["+"].phase, { "=": "EXECUTE" });
      assert.ok(JSON.stringify(next).length < JSON.stringify(first).length);
      for (const odd of ["-1", "999", "x"]) assert.equal((await get(odd)).run.phase, "EXECUTE");
      const panel = await viewer.panel("a", "d" + first.version) as any;
      assert.ok(panel.patch && !panel.run);
      // A panel from an older version of the server doesn't know patches.
      assert.ok((await viewer.panel("a", String(first.version)) as any).run);
    } finally { viewer.close(); }
  });
});

describe("A swarm whose sent record was dropped", () => {
  it("still brings a page and a panel up to date", async () => {
    const swarms = new Map(["a", "b", "c", "d", "e", "f"].map(id => [id, { swarm_id: id, request: id, phase: "PLAN", config: { models: {} }, teams: {}, tasks: {}, artifacts: {},
      events: [], call_logs: [], blackboard: { decisions: [], issues: [], messages: [{ message_id: "m1", body: "one" }, { message_id: "m2", body: "two" }], kv: {} } } as unknown as SwarmRecord]));
    const viewer = new LiveViewer({ getSwarm: id => swarms.get(id)!, listSwarms: () => [...swarms.keys()] }, { mode: "link", log: () => {} });
    try {
      for (const id of swarms.keys()) viewer.changed(id);
      const url = await viewer.url();
      const page = async (id: string, since?: number) => (await fetch(`${url}run?id=${id}${since === undefined ? "" : `&since=${since}`}`)).json() as any;
      const seen = { page: await page("a"), panel: await viewer.panel("a", -1) as any };
      // More swarms than are kept, and meanwhile the first one loses a message.
      for (const id of ["b", "c", "d", "e", "f"]) { await page(id); await viewer.panel(id, -1); }
      const sw = swarms.get("a")!;
      sw.blackboard.messages.shift();
      sw.phase = "EXECUTE";
      viewer.changed("a");
      const next = { page: await page("a", seen.page.version), panel: await viewer.panel("a", "d" + seen.panel.version) as any };
      assert.deepEqual(applyPatch(seen.page.run, next.page.patch), (await page("a")).run);
      assert.deepEqual(applyPatch(seen.panel.run, next.panel.patch), (await viewer.panel("a", -1) as any).run);
      assert.equal((await page("a")).run.blackboard.messages.length, 1);
    } finally { viewer.close(); }
  });
});

describe("What agents are doing right now", () => {
  async function run(watch: boolean) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bb-activity-"));
    fs.writeFileSync(path.join(root, "a.ts"), "CONTENT_OF_A\n");
    const { registry } = createDefaultAdapterRegistry();
    let turn = 0;
    registry.register(new MockAdapter("mock", async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      return turn++ === 0 ? { text: "", tool_calls: [{ id: "c1", name: "fs_read", input: { path: "a.ts" } }], stop_reason: "tool_use" }
        : { text: "", json: { status: "complete", deliverable: { ok: true }, assumptions: [], needs: [], self_check: { passed: true, notes: "" } } };
    }));
    const coordinator = new SwarmCoordinator({ adapters: registry, execution: { root } });
    const seen: Activity[] = [];
    let id = "";
    if (watch) coordinator.onChange = () => { for (const item of coordinator.activities(id)?.values() ?? []) if (seen.at(-1)?.state !== item.state) seen.push({ ...item }); };
    const init = await coordinator.initSwarm({ request: "Read it", profile_hint: "software_project", skip_validation_pings: true, checkpoint: false,
      models: { m: { provider: "mock", model: "mock-fast", capabilities: { tool_calling: true } } }, model_bindings: { tiers: { orchestrator: "m", team_lead: "m", specialist: "m" } },
      execution: { workspace: ".", allow: { "*": ["fs_read"] } } } as any) as any;
    id = init.swarm_id;
    coordinator.submitPlan(init.suggested_plan);
    const team = init.suggested_plan.teams[0].team_id;
    coordinator.spawnTeam(id, team);
    await coordinator.dispatchTask({ swarm_id: id, team_id: team, specialist_role: coordinator.getSwarm(id).teams[team].specialists[0].role_id!, task: { objective: "Read a.ts", output_spec: "x", acceptance: ["y"] } });
    fs.rmSync(root, { recursive: true, force: true });
    return { coordinator, seen, id, sw: coordinator.getSwarm(id) };
  }

  it("follows an agent from its slot through its tools, and forgets it afterwards", async () => {
    const { coordinator, seen, id, sw } = await run(true);
    assert.deepEqual(seen.map(({ state, tool, target }) => [state, tool, target]),
      [["waiting", undefined, undefined], ["thinking", undefined, undefined], ["tool", "fs_read", "a.ts"], ["thinking", undefined, undefined]]);
    assert.equal(coordinator.activities(id)?.size, 0);
    // Only in memory: neither the record nor its events grow.
    assert.ok(!sw.events.some(event => /activity/.test(event.type)));
    const sent = viewerRecord(sw) as any;
    assert.deepEqual(sent.tool_log.map((t: any) => [t.tool, t.detail.path, t.ok]), [["fs_read", "a.ts", true]]);
    assert.ok(!sent.events.some((event: any) => event.type === "tool_called"));
    assert.doesNotMatch(JSON.stringify(sent), /CONTENT_OF_A/);
  });

  /** One specialist call per entry. The adapter plays them in turn. */
  async function specialist(reply: (turn: number, req: any, ctx: any) => Promise<any>, extra: object = {}) {
    const dir = fs.mkdtempSync(path.join(process.env.BUILDING_BLOCKS_CHECKPOINT_DIR!, "activity-"));
    const { registry } = createDefaultAdapterRegistry();
    let turn = 0;
    registry.register(new MockAdapter("mock", ((req: any, _entry: any, ctx: any) => reply(turn++, req, ctx)) as any));
    const coordinator = new SwarmCoordinator({ adapters: registry });
    const states: string[] = [];
    let id = "";
    coordinator.onChange = () => { for (const item of coordinator.activities(id)?.values() ?? []) if (states.at(-1) !== item.state) states.push(item.state); };
    const model = { provider: "mock", model: "mock-fast" };
    const init = await coordinator.initSwarm({ request: "Do it", profile_hint: "software_project", skip_validation_pings: true, checkpoint_path: path.join(dir, "run.json"),
      models: { m: model, spare: { ...model, model: "mock-spare" } }, model_bindings: { tiers: { orchestrator: "m", team_lead: "m", specialist: "m" } }, ...extra } as any) as any;
    id = init.swarm_id;
    coordinator.submitPlan(init.suggested_plan);
    const team = init.suggested_plan.teams[0].team_id;
    coordinator.spawnTeam(id, team);
    const dispatch = () => coordinator.dispatchTask({ swarm_id: id, team_id: team, specialist_role: coordinator.getSwarm(id).teams[team].specialists[0].role_id!, task: { objective: "Do it", output_spec: "x", acceptance: ["y"] } });
    return { coordinator, states, id, dir, dispatch, file: coordinator.getSwarm(id).checkpoint_path! };
  }
  const done = { text: "", json: { status: "complete", deliverable: { ok: true }, assumptions: [], needs: [], self_check: { passed: true, notes: "" } } };
  const failure = (code: string) => new SwarmAdapterError({ code, message: code, retryable: code === "server_error" } as any);

  it("shows a retry, and is empty after a success or a failure", async () => {
    const retried = await specialist(async turn => { if (!turn) throw failure("server_error"); return done; }, { retry: { backoff_ms: [5] } });
    await retried.dispatch();
    assert.deepEqual(retried.states, ["waiting", "thinking", "retrying", "waiting", "thinking"]);
    assert.equal(retried.coordinator.activities(retried.id)?.size, 0);
    const failed = await specialist(async () => { throw failure("invalid_request"); });
    await failed.dispatch().catch(() => {});
    assert.deepEqual(failed.states, ["waiting", "thinking"]);
    assert.equal(failed.coordinator.activities(failed.id)?.size, 0);
    const switched = await specialist(async turn => { if (!turn) throw failure("model_not_found"); return done; }, { fallbacks: { m: ["spare"] } });
    await switched.dispatch();
    assert.ok(switched.coordinator.getSwarm(switched.id).call_logs.some(call => call.alias === "spare" && !call.error));
    assert.equal(switched.coordinator.activities(switched.id)?.size, 0);
    for (const { dir } of [retried, failed, switched]) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("is empty after a call is stopped in the middle", async () => {
    const run = await specialist((_turn, _req, ctx) => new Promise((_, reject) => ctx.abort.addEventListener("abort", () => reject(failure("timeout")))));
    const sw = run.coordinator.getSwarm(run.id), agent = sw.orchestrator, stop = new AbortController();
    const call = run.coordinator.pipeline.execute({ swarm_id: run.id, config: sw.config, limits: sw.limits, agent, abort: stop.signal, budget: (run.coordinator as any).budgets.get(run.id),
      request: { system: "", messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }] }, callbacks: { onActivity: (run.coordinator as any).acting(sw, agent.agent_id) } } as any);
    while (run.states.at(-1) !== "thinking") await new Promise(resolve => setTimeout(resolve, 2));
    assert.equal(run.coordinator.activities(run.id)?.size, 1);
    stop.abort();
    await assert.rejects(call);
    assert.equal(run.coordinator.activities(run.id)?.size, 0);
    fs.rmSync(run.dir, { recursive: true, force: true });
  });

  it("keeps a call from before a resume away from the resumed swarm", async () => {
    let release = () => {};
    const run = await specialist(async () => { await new Promise<void>(resolve => { release = resolve; }); return done; });
    const call = run.dispatch().catch(() => {});
    while (run.states.at(-1) !== "thinking") await new Promise(resolve => setTimeout(resolve, 2));
    const old = run.coordinator.getSwarm(run.id);
    await run.coordinator.resumeSwarm(run.file);
    const resumed = run.coordinator.getSwarm(run.id);
    assert.notEqual(resumed, old);
    assert.equal(run.coordinator.activities(run.id), undefined);
    // The same agent works again before the old call ends.
    const agent = Object.values(resumed.teams).flatMap(team => team.specialists)[0].agent_id;
    (run.coordinator as any).acting(resumed, agent)("thinking");
    release();
    await call;
    // The resume let go of the caller, so wait for the old call itself.
    while (!old.call_logs.length) await new Promise(resolve => setTimeout(resolve, 2));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual([...run.coordinator.activities(run.id)?.values() ?? []].map(item => item.state), ["thinking"]);
    fs.rmSync(run.dir, { recursive: true, force: true });
  });

  it("costs nothing without a viewer", async () => {
    const { coordinator, id } = await run(false);
    assert.equal(coordinator.activities(id), undefined);
  });

  it("shows the current step, or the last finished one from a checkpoint", () => {
    const sw = { swarm_id: "s", phase: "EXECUTE", config: { models: {} }, teams: {}, call_logs: [], blackboard: { messages: [], kv: {} },
      events: [{ type: "model_call_started", timestamp: at(1), payload: { trace_id: "x", agent_id: "a", task_id: "t", alias: "m", attempt: 1 } }],
      tasks: { t: { task_id: "t", agent_id: "a", team_id: "q", status: "running", execution_attempts: 2, spec: { objective: "Fix it" } } },
      tool_log: [{ task_id: "t", agent_id: "a", attempt: 1, tool: "fs_list", ok: true, detail: {} }, { task_id: "t", agent_id: "a", attempt: 2, tool: "fs_read", ok: true, detail: { path: "given.ts", given: true } },
        { task_id: "t", agent_id: "a", attempt: 2, tool: "fs_write", ok: true, detail: { path: "a.ts" } }] };
    const from = (activities?: Map<string, Activity>) => { const [w] = processView(sw, activities).working; return [w.state, w.tool, w.target, w.steps, w.since]; };
    assert.deepEqual(from(), [undefined, "fs_write", "a.ts", 1, at(1)]);
    assert.deepEqual(from(new Map([["a", { state: "tool", tool: "run_command", target: "test", since: at(5) }]])), ["tool", "run_command", "test", 1, at(5)]);
    assert.deepEqual(from(new Map([["a", { state: "thinking", since: at(5) }]])), ["thinking", undefined, undefined, 1, at(1)]);
  });
});
