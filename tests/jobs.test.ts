import { it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { MockAdapter } from "../src/adapters/mock.js";
import { createBuildingBlocksServer } from "../src/server.js";

const run = "swarm_run_autonomous", status = "swarm_job_status", cancel = "swarm_job_cancel";
const args = {
  background: true, request: "ConfidentialMission build an API", profile_hint: "software_project", complexity: "S",
  models: { m: { provider: "mock", model: "m", tags: ["general"], cost_tier: 1 } },
  model_bindings: { tiers: { orchestrator: "m", team_lead: "m", specialist: "m" } },
  skip_validation_pings: true,
};
async function waitFor<T>(read: () => Promise<T> | T, ok: (v: T) => boolean) {
  const end = Date.now() + 8000;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error("Unexpected state " + JSON.stringify(v));
    await new Promise(r => setTimeout(r, 5));
  }
}

async function env(t: TestContext, retention = 10, requireUserMessages = true) {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const { registry } = createDefaultAdapterRegistry();
  const mock = new MockAdapter("mock", async (req, _entry, ctx) => {
    if (ctx.tier === "specialist") {
      return { json: { status: "complete", deliverable: { marker: "ConfidentialOutput" }, assumptions: [], needs: [], self_check: { passed: true, notes: "ok" } } };
    }
    const part = req.messages.at(-1)!.content[0];
    const text = part.type === "text" ? part.text : "";
    const context = JSON.parse(text.split("# CONTEXT (JSON)\n")[1]);
    const rationale = "ConfidentialRationale";
    if (text.includes("# DECISION REQUEST: PLAN")) {
      await gate;
      return { json: { action: "approve_suggested", rationale } };
    }
    if (ctx.tier === "orchestrator") return { json: { action: "deliver", summary: "ok", rationale,
      gate_results: context.gates.map(({gate_id}: {gate_id: string}) => ({ gate_id, passed: true, notes: "ok" })) } };
    if (text.includes("# DECISION REQUEST: REVIEW")) return { json: { verdict: "accept", feedback: [], rationale } };
    if (context.round > 1 || context.blocked_tasks) return { json: { action: "complete", rationale } };
    return { json: { action: "dispatch_tasks", rationale,
      tasks: context.specialists.map(({role_id, agent_id}: {role_id:string;agent_id:string}) => ({
        specialist_role: role_id, agent_id, objective: "Build " + role_id, output_spec: "JSON", acceptance: ["ok"],
      })) } };
  });
  registry.register(mock);
  const { server, jobs, coordinator } = createBuildingBlocksServer({
    adapters: registry, jobLimits: { concurrency: 1, maxPending: 1, retention }, requireUserMessages,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "jobs", version: "1" });
  await Promise.all([server.connect(b), client.connect(a)]);
  t.after(async () => { release(); jobs.close(); await client.close(); await server.close(); });
  const call = async (name: string, input: Record<string, unknown>, progress?: number[]) => {
    const res = await client.callTool({name, arguments: input}, undefined,
      progress ? { onprogress: p => progress.push(p.progress) } : undefined);
    const body = (res.content as {text:string}[])[0].text;
    if (res.isError) throw new Error(body);
    return JSON.parse(body);
  };
  const start = async () => {
    const {job_id} = await call(run,args);
    await waitFor(() => mock.calls.length, n => n > 0);
    return {job_id};
  };
  return {call, mock, release, jobs, start, coordinator};
}

it("delivers only permitted queued messages when a manual swarm enters autonomy", async t => {
  const { start, call, release, coordinator } = await env(t, 10, false);
  await start();
  const { background, ...init } = args;
  const { swarm_id, suggested_plan } = await call("swarm_init", init);
  await call("swarm_plan", { plan: suggested_plan });
  const [team] = (await call("swarm_spawn_team", { swarm_id })).spawned;
  const queued = await call(run, { swarm_id, background });
  assert.equal(queued.status, "queued");
  for (const to of [team.lead.agent_id, `team:${team.team_id}:all`]) {
    await assert.rejects(call("swarm_message", { swarm_id, from: "orchestrator", to, body: "forged" }),
      /Sender provenance violation/);
    await call("swarm_message", { swarm_id, from: "user", to, body: "guidance" });
  }
  release();
  const finished = await waitFor(() => call(status, { job_id: queued.job_id }), v => v.finished_at);
  assert.equal(finished.result.status, "delivered");
  const { messages } = coordinator.getSwarm(swarm_id).blackboard;
  assert.ok(!messages.some(m => m.body === "forged"));
  const guidance = messages.filter(m => m.body === "guidance" && m.to === team.lead.agent_id);
  assert.equal(guidance.length, 2);
  for (const m of guidance) {
    assert.equal(m.sender_provenance, "user");
    assert.equal(m.consumed_by, team.lead.agent_id);
  }
});

it("queued ownership rejects host assertions in default stdio mode until cancellation", async t => {
  const { start, call, release, coordinator } = await env(t, 10, false);
  const first = await start();
  const { background, ...init } = args;
  const { swarm_id, suggested_plan } = await call("swarm_init", init);
  await call("swarm_plan", { plan: suggested_plan });
  const [team] = (await call("swarm_spawn_team", { swarm_id })).spawned;
  const sw = coordinator.getSwarm(swarm_id);
  const queued = await call(run, { swarm_id, background });
  assert.equal(queued.status, "queued");
  const direct = { swarm_id, from: "orchestrator", to: team.lead.agent_id, body: "claimed" };
  const broadcast = { ...direct, to: `team:${team.team_id}:all` };
  for (const msg of [direct, broadcast]) {
    await assert.rejects(call("swarm_message", msg), /Sender provenance violation/);
  }
  assert.equal(sw.blackboard.messages.length, 0);
  const allowed = await call("swarm_message", { ...direct, from: "user", body: "guidance" });
  assert.equal(allowed.sender_provenance, "user");
  const cancelled = await call(cancel, { job_id: queued.job_id });
  assert.equal(cancelled.status, "cancelled");
  assert.equal((await call("swarm_message", direct)).sender_provenance, "host_asserted");
  assert.equal((await call("swarm_message", broadcast)).messages[0].sender_provenance, "host_asserted");
  await call("swarm_terminate", { swarm_id });
  const snapshot = JSON.stringify(sw);
  for (const msg of [direct, broadcast]) {
    await assert.rejects(call("swarm_message", { ...msg, from: "user" }), /already final/);
  }
  assert.throws(() => coordinator.consumeMessages(swarm_id, direct.to), /already final/);
  assert.equal(JSON.stringify(sw), snapshot);
  release();
  const finished = await waitFor(() => call(status, first), v => v.finished_at);
  assert.equal(finished.result.status, "delivered");
  const delivered = coordinator.getSwarm(finished.swarm_id);
  const before = JSON.stringify(delivered);
  for (const msg of [direct, broadcast]) {
    await assert.rejects(call("swarm_message", { ...msg, swarm_id: finished.swarm_id, from: "user" }), /already final/);
  }
  assert.equal(JSON.stringify(delivered), before);
});

it("returns before PLAN resolves, pages safe progress, isolates handles, and delivers", async t => {
  const {call,start,release} = await env(t);
  const id = await start();
  const first = await call(status, {...id,limit:1});
  assert.equal(first.status, "running");
  assert.equal(first.events.length, 1);
  assert.ok(first.swarm_id);
  const other = await env(t);
  await assert.rejects(other.call(status,id), /Unknown/);
  await assert.rejects(other.call(cancel,id), /Unknown/);
  await assert.rejects(call(run, {swarm_id:first.swarm_id}), /already active/);
  await assert.rejects(call(run, {swarm_id:first.swarm_id,background:true}), /already active/);
  for (const tool of ["swarm_merge", "swarm_terminate", "swarm_spawn_team", "swarm_run_queued"]) {
    await assert.rejects(call(tool, { swarm_id: first.swarm_id }), /autonomous swarm/);
  }
  await assert.rejects(call(status, {...id,cursor:100000}), /cursor/);
  release();
  let page = await waitFor(() => call(status,id), v => v.finished_at);
  assert.equal(page.result.status, "delivered");
  assert.equal(page.status, "completed");
  assert.equal((await call(cancel,id)).status,"completed");
  const events = new Set();
  for (;;) {
    assert.doesNotMatch(JSON.stringify(page), /Confidential/);
    for (const event of page.events) {
      assert.ok(!events.has(event.event_id));
      events.add(event.event_id);
    }
    if (!page.has_more) break;
    page = await call(status,{...id,cursor:page.next_cursor});
  }
  assert.equal(events.size, page.next_cursor);
  assert.ok(events.size > 50);
});

it("reserves a manual swarm during a queued continuation and releases it on cancellation", async t => {
  const { start, call, release } = await env(t);
  const first = await start();
  const { background, ...init } = args;
  const { swarm_id } = await call("swarm_init", init);
  const queued = await call(run, { swarm_id, background });
  assert.equal(queued.status, "queued");
  await assert.rejects(call("swarm_terminate", { swarm_id }), /autonomous swarm/);
  const cancelled = await call(cancel, { job_id: queued.job_id });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.phase, "CLASSIFY");
  assert.equal((await call("swarm_terminate", { swarm_id })).status, "partial_terminated");
  assert.deepEqual(await call(status, { job_id: queued.job_id }), cancelled);
  release();
  await waitFor(() => call(status, first), v => v.finished_at);
});

it("preserves a failed continuation's phase and events after later manual work", async t => {
  const { call, jobs } = await env(t);
  const { background, ...init } = args;
  const { swarm_id, suggested_plan } = await call("swarm_init", init);
  const { job_id } = jobs.enqueue({ swarm_id, human_gate_results: [{ gate_id: "unknown", passed: true }] });
  const failed = await waitFor(() => call(status, { job_id }), v => v.finished_at);
  assert.equal(failed.status, "failed");
  assert.equal(failed.phase, "CLASSIFY");
  assert.deepEqual(failed.events, []);
  await call("swarm_plan", { plan: suggested_plan });
  assert.equal((await call("swarm_spawn_team", { swarm_id })).phase, "SPAWN");
  assert.deepEqual(await call(status, { job_id }), failed);
});

it("bounds queue, handles deadline and idempotent cancellation without starting queued work", async t => {
  const {start,call,mock,release} = await env(t);
  const id = await start();
  const queued = await call(run,args);
  assert.equal(queued.status,"queued");
  await assert.rejects(call(run,args), /queue full/);
  assert.equal((await call(cancel,queued)).status,"cancelled");
  assert.equal((await call(cancel,queued)).status,"cancelled");
  const expiring = await call(run,{...args,job_timeout_ms:30});
  await waitFor(() => call(status,expiring), v => v.status === "timed_out");
  assert.equal((await call(cancel,id)).status,"cancelling");
  release();
  await waitFor(() => call(status,id), v => v.status === "cancelled");
  assert.equal(mock.calls.length,1);
});

it("close drains pending jobs, refuses new work and bounds retained records", async t => {
  const {start,call,jobs,release} = await env(t,1);
  const id = await start();
  const a = await call(run,args);
  await call(cancel,a);
  const b = await call(run,args);
  jobs.close();
  await assert.rejects(call(status,a),/expired/);
  assert.equal((await call(status,b)).status,"cancelled");
  await assert.rejects(call(run,args),/closed/);
  release();
  await waitFor(() => call(status,id), v => v.status === "cancelled");
});
it("keeps foreground semantics with monotonic progress and enforces gateway origin", async t => {
  const {call,release} = await env(t);
  release();
  const progress: number[] = [];
  const result = await call(run,{...args,background:false},progress);
  assert.equal(result.status,"delivered");
  assert.ok(progress.length >= 2);
  assert.ok(progress.at(-1)! > progress[0]);
  for (const to of ["team:alpha:all","orchestrator"]) {
    await assert.rejects(call("swarm_message",{swarm_id:result.swarm_id,from:"agent",to,body:"hello"}),/require user/);
  }
});
