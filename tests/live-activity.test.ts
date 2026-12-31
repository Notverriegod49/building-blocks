import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { MockAdapter } from "../src/adapters/mock.js";
import { createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { SwarmCoordinator } from "../src/swarm/coordinator.js";
import type { Activity } from "../src/swarm/activity.js";
import type { SwarmRecord } from "../src/types.js";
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
