import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MockAdapter, createDefaultAdapterRegistry } from "../src/adapters/index.js";
import type { ExecutionConfig } from "../src/tools/workspace.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { VERSION } from "../src/version.js";
import { CAPS, configuredProviders, smoke } from "../scripts/provider-smoke.js";
import type { RoleProfile } from "../src/types.js";

const floor = { min_teams: 1, min_specialists: 1 };
const profile: RoleProfile = {
  profile_id: "tiny", domain: "Editing", description: "Copy", keywords: ["tiny"],
  orchestrator_title: "Editor", orchestrator_persona: "Edit.",
  team_templates: [{
    team_id: "copy", name: "Copy", lead_title: "Lead", lead_persona: "Lead.", mandate: "Write",
    specialists: [{ role_id: "writer", title: "Writer", persona: "Write.", skills: [], typical_tasks: [], outputs: [], default_count: 3 }],
    produces: ["text"], consumes: [], optional: false, scale_rule: "three",
  }],
  cross_cutting_teams: [], integration_order: ["copy"],
  acceptance_gates: [{ gate_id: "quality", owner: "orchestrator", criteria: ["Reviewed"] }],
  min_staffing: { S: floor, M: floor, L: floor, XL: floor },
};
const base = {
  request: "tiny job", profile_hint: "tiny", complexity: "M", skip_validation_pings: true,
  models: { m: { provider: "mock", model: "m" } },
  model_bindings: { tiers: { orchestrator: "m", team_lead: "m", specialist: "m" } },
};

async function env(t: TestContext, opts: { tasks?: number; pin?: number; gate?: unknown; integrate?: unknown } = {}, execution?: ExecutionConfig) {
  const previous = process.env.BUILDING_BLOCKS_CHECKPOINT_DIR;
  const dir = mkdtempSync(join(tmpdir(), "phase0-"));
  process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = dir;
  const { registry } = createDefaultAdapterRegistry();
  const mock = new MockAdapter("mock", async (req, _entry, ctx) => {
    const part = req.messages.at(-1)!.content[0];
    const text = part.type === "text" ? part.text : "";
    if (ctx.tier === "specialist") {
      await new Promise((r) => setTimeout(r, 5));
      return { json: { status: "complete", deliverable: { ok: true }, assumptions: [], needs: [], self_check: { passed: true, notes: "" } } };
    }
    if (text.includes("REQUEST: PLAN")) return { json: { action: "approve_suggested", rationale: "ok" } };
    if (ctx.tier === "orchestrator") {
      if (opts.integrate) return { json: opts.integrate };
      return { json: { action: "deliver", rationale: "ok", gate_results: [opts.gate ?? { gate_id: "quality", passed: true }] } };
    }
    if (text.includes("REQUEST: REVIEW")) return { json: { verdict: "accept", feedback: [], rationale: "ok" } };
    return { json: { action: "dispatch_tasks", rationale: "ok", tasks: Array.from({ length: opts.tasks ?? 1 }, (_, i) => ({
      specialist_role: "writer", objective: `Task ${i}`, output_spec: "JSON", acceptance: ["ok"],
      ...(opts.pin === i ? { agent_id: "copy_writer_1" } : {}),
    })) } };
  });
  registry.register(mock);
  const { server, coordinator, jobs } = createBuildingBlocksServer({ adapters: registry, execution });
  coordinator.profiles.register(profile);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "phase0", version: "1" });
  await Promise.all([server.connect(b), client.connect(a)]);
  t.after(async () => {
    jobs.close(); await client.close(); await server.close();
    if (previous === undefined) delete process.env.BUILDING_BLOCKS_CHECKPOINT_DIR;
    else process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const raw = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    return { error: Boolean(res.isError), body: JSON.parse((res.content as { text: string }[])[0].text) };
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await raw(name, args);
    assert.equal(res.error, false, JSON.stringify(res.body));
    return res.body;
  };
  return { call, raw, coordinator, client, dir, mock };
}

const files = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".json"));

describe("compact host results", () => {
  it("keeps decision fields, resolves the final and pages matching events without gaps", async (t) => {
    const { call, client } = await env(t, { tasks: 3 });
    const run = await call("swarm_run_autonomous", { ...base, limits: { review_batch_size: 1 }, result_mode: "summary" });
    const { swarm_id } = run;
    assert.equal(run.status, "delivered");
    assert.equal(run.total_model_calls, 9);
    assert.equal(run.has_final, true);
    assert.equal("final" in run, false);
    assert.ok(JSON.stringify(run, null, 2).length < 6000);
    assert.equal(run.final_uri, `swarm://${swarm_id}/final`);
    const read = async (uri: string) => JSON.parse(((await client.readResource({ uri })).contents[0] as { text: string }).text);
    const full = await call("swarm_run_autonomous", { swarm_id, result_mode: "full" });
    assert.deepEqual(await read(run.final_uri), full.final);
    for (const key of ["failure_reason", "top_issues", "open_issues", "gate_results", "budget", "pending_human_gates",
      "escalations", "checkpoint_path", "total_model_calls"]) {
      assert.ok(key in run);
      assert.deepEqual(run[key], full[key]);
    }
    const { events } = await read(`swarm://${swarm_id}/log`);
    const repeated = events.find((e: { type: string }, i: number) =>
      events.slice(i + 1).some((other: { type: string }) => e.type === other.type));
    assert.ok(repeated);
    for (const event_type of [undefined, repeated.type, "unknown"]) {
      let cursor = 0;
      const seen = [];
      for (;;) {
        const page = await call("swarm_log", { swarm_id, cursor, limit: 2, event_type });
        assert.ok(page.events.length <= 2);
        seen.push(...page.events);
        if (!page.has_more) break;
        assert.ok(page.next_cursor > cursor);
        cursor = page.next_cursor;
      }
      assert.deepEqual(seen, events.filter((e: { type: string }) => !event_type || e.type === event_type));
    }
    for (const args of [{ cursor: events.length + 1 }, { limit: 101 }, { limit: 0 }]) {
      assert.ok((await client.callTool({ name: "swarm_log", arguments: { swarm_id, ...args } })).isError);
    }
  });

  it("links to manual termination results without inlining artifacts", async (t) => {
    const { call, client } = await env(t);
    const { swarm_id } = await call("swarm_init", base);
    const partial = await call("swarm_terminate", { swarm_id, result_mode: "summary" });
    assert.equal(partial.status, "partial_terminated");
    assert.equal("team_deliverables" in partial, false);
    const resource = await client.readResource({ uri: partial.final_uri });
    assert.deepEqual(JSON.parse((resource.contents[0] as { text: string }).text).usage, partial.usage);
  });

  it("reports no final when paused and keeps partial results accessible after a cap", async (t) => {
    const { call, client } = await env(t, { integrate: { action: "escalate_human", rationale: "Check" } });
    const paused = await call("swarm_run_autonomous", { ...base, result_mode: "summary" });
    assert.equal(paused.status, "awaiting_human");
    assert.equal(paused.has_final, false);
    assert.equal(paused.final_uri, null);
    assert.match(paused.notes.join(" "), /escalated to human: Check/);
    const capped = await call("swarm_run_autonomous", { ...base, result_mode: "summary", max_model_calls: 1 });
    assert.equal(capped.status, "call_cap_reached");
    assert.ok(capped.failure_reason);
    assert.equal(capped.has_final, true);
    const resource = await client.readResource({ uri: capped.final_uri });
    assert.equal(JSON.parse((resource.contents[0] as { text: string }).text).status, "partial_terminated");
  });
});

describe("autonomous assignment", () => {
  it("adds specialists when more tasks are ready than the team has", async (t) => {
    const { call, coordinator } = await env(t, { tasks: 6 });
    const run = await call("swarm_run_autonomous", base);
    assert.equal(run.status, "delivered", run.failure_reason);
    const sw = coordinator.getSwarm(run.swarm_id);
    assert.equal(new Set(Object.values(sw.tasks).map((x) => x.agent_id)).size, 6);
    const added = sw.events.filter((e) => e.type === "specialist_added").map((e) => e.payload.agent_id);
    assert.deepEqual(added, ["copy_writer_4", "copy_writer_5", "copy_writer_6"]);
    const [first, , , fourth] = sw.teams.copy.specialists;
    assert.deepEqual({ ...fourth, agent_id: first.agent_id }, first);
  });

  it("keeps the team of a run that was planned before it continues", async (t) => {
    const { call, coordinator } = await env(t, { tasks: 6 });
    const { swarm_id } = await call("swarm_init", base);
    await call("swarm_plan", { swarm_id });
    await call("swarm_spawn_team", { swarm_id });
    const run = await call("swarm_run_autonomous", { swarm_id });
    assert.equal(run.status, "delivered", run.failure_reason);
    assert.equal(coordinator.getSwarm(swarm_id).teams.copy.specialists.length, 3);
  });

  it("does not show leads a command's arguments", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "phase0-ws-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { call, mock } = await env(t, {}, { root, commands: { check: { argv: [process.execPath, "--token", "example-value"] },
      test: { argv: [process.execPath, "t.js"], description: "Run the tests" } } });
    await call("swarm_run_autonomous", { ...base, execution: { workspace: ".", allow: { "*": ["run_command"] } } });
    const sent = JSON.stringify(mock.calls.map((c) => c.req));
    assert.match(sent, /\\"commands\\":\{\\"check\\":\\"\\",\\"test\\":\\"Run the tests\\"\}/);
    assert.ok(!sent.includes("example-value"));
  });

  it("spreads a wave larger than a team that can't grow instead of piling overflow on one agent", async (t) => {
    for (const fixed of [{ limits: { max_specialists_per_team: 3 } }, { staffing: { target_specialists: 3 } }]) {
      const { call, coordinator } = await env(t, { tasks: 6 });
      const run = await call("swarm_run_autonomous", { ...base, ...fixed });
      assert.equal(run.status, "delivered", run.failure_reason);
      const counts: Record<string, number> = {};
      for (const task of Object.values(coordinator.getSwarm(run.swarm_id).tasks)) counts[task.agent_id] = (counts[task.agent_id] ?? 0) + 1;
      assert.deepEqual(Object.values(counts), [2, 2, 2]);
    }
  });

  it("keeps an explicit assignment and routes implicit work around it", async (t) => {
    const { call, coordinator } = await env(t, { tasks: 3, pin: 2 });
    const run = await call("swarm_run_autonomous", base);
    const tasks = Object.values(coordinator.getSwarm(run.swarm_id).tasks);
    assert.equal(new Set(tasks.map((x) => x.agent_id)).size, 3);
    assert.equal(tasks.find((x) => x.spec.objective === "Task 2")!.agent_id, "copy_writer_1");
  });
});

describe("failure reasons", () => {
  it("explains a malformed decision in one field for foreground, status and background callers", async (t) => {
    const { call } = await env(t, { gate: { gate_id: "__proto__x", passed: true } });
    const run = await call("swarm_run_autonomous", base);
    assert.equal(run.status, "failed");
    assert.match(run.failure_reason, /Unknown gate_id: __proto__x/);
    assert.equal(run.top_issues[0].severity, "error");
    assert.match((await call("swarm_status", { swarm_id: run.swarm_id })).failure_reason, /Unknown gate_id/);

    let job = await call("swarm_run_autonomous", { ...base, background: true });
    while (!job.finished_at) { await new Promise((r) => setTimeout(r, 5)); job = await call("swarm_job_status", { job_id: job.job_id }); }
    assert.equal(job.status, "failed");
    assert.match(job.failure_reason, /unusable decision.*swarm_status/);
    assert.doesNotMatch(JSON.stringify(job), /__proto__x/, "model text stays out of job status");
    assert.match((await call("swarm_status", { swarm_id: job.swarm_id })).failure_reason, /Unknown gate_id/);
  });

  it("keeps a model-written rationale out of background job status", async (t) => {
    const { call } = await env(t, { integrate: { action: "terminate", rationale: "PRIVATE-RATIONALE" } });
    let job = await call("swarm_run_autonomous", { ...base, background: true });
    while (!job.finished_at) { await new Promise((r) => setTimeout(r, 5)); job = await call("swarm_job_status", { job_id: job.job_id }); }
    assert.match(job.failure_reason, /orchestrator terminated the run/);
    assert.doesNotMatch(JSON.stringify(job), /PRIVATE-RATIONALE/);
    assert.match((await call("swarm_status", { swarm_id: job.swarm_id })).failure_reason, /PRIVATE-RATIONALE/);
  });

  it("carries the refused gate into an exhausted run", async (t) => {
    const { call } = await env(t, { gate: { gate_id: "quality", passed: false } });
    const run = await call("swarm_run_autonomous", { ...base, max_integration_rounds: 1 });
    assert.equal(run.status, "terminated");
    assert.match(run.failure_reason, /rounds exhausted.*gate quality failed/);
  });

  it("reports a background run rejected before it starts, with secrets redacted", async (t) => {
    const { call, dir } = await env(t);
    const name = "sk-abcdefghijklmnopqrstuvwxyz.json";
    writeFileSync(join(dir, name), "{}");
    let job = await call("swarm_run_autonomous", { ...base, background: true, checkpoint_path: name });
    while (!job.finished_at) { await new Promise((r) => setTimeout(r, 5)); job = await call("swarm_job_status", { job_id: job.job_id }); }
    assert.equal(job.status, "failed");
    assert.match(job.failure_reason, /already exists/);
    assert.doesNotMatch(JSON.stringify(job), /sk-abcdefgh/);
    assert.ok(!job.failure_reason.includes(dir), "the server's directory stays private");

    writeFileSync(join(dir, "blocker"), "");
    for (const checkpoint_path of ["../escape.json", "blocker/nested.json"]) {
      job = await call("swarm_run_autonomous", { ...base, background: true, checkpoint_path });
      while (!job.finished_at) { await new Promise((r) => setTimeout(r, 5)); job = await call("swarm_job_status", { job_id: job.job_id }); }
      assert.equal(job.status, "failed");
      assert.ok(!job.failure_reason.includes(dir), job.failure_reason);
    }
  });

  it("is null on delivery", async (t) => {
    const { call } = await env(t);
    const run = await call("swarm_run_autonomous", base);
    assert.equal(run.status, "delivered");
    assert.equal(run.failure_reason, null);
  });
});

describe("automatic checkpoints", () => {
  it("writes a resumable checkpoint and returns the name swarm_resume accepts", async (t) => {
    const { call, dir } = await env(t);
    const run = await call("swarm_run_autonomous", base);
    assert.match(run.checkpoint_path, /^auto-\d{8}T\d{6}-[0-9a-f]{8}\.json$/);
    assert.deepEqual(files(dir), [run.checkpoint_path]);
    const file = join(dir, run.checkpoint_path);
    const compact = readFileSync(file, "utf8");
    assert.equal(JSON.parse(compact).swarm_id, run.swarm_id);
    assert.equal(compact, JSON.stringify(JSON.parse(compact)));
    writeFileSync(file, JSON.stringify(JSON.parse(compact), null, 2));
    const resumed = await call("swarm_resume", { checkpoint_path: run.checkpoint_path });
    assert.equal(resumed.swarm_id, run.swarm_id);
  });

  it("honors the opt-out and an explicit path, and refuses both together", async (t) => {
    const { call, raw, dir } = await env(t);
    assert.equal((await call("swarm_run_autonomous", { ...base, checkpoint: false })).checkpoint_path, null);
    assert.deepEqual(files(dir), []);
    assert.equal((await call("swarm_run_autonomous", { ...base, checkpoint_path: "mine.json" })).checkpoint_path, "mine.json");
    assert.deepEqual(files(dir), ["mine.json"]);
    assert.equal((await raw("swarm_run_autonomous", { ...base, checkpoint: false, checkpoint_path: "x.json" })).error, true);
  });

  it("runs with a warning when the checkpoint directory cannot be created", async (t) => {
    const { call, dir } = await env(t);
    writeFileSync(join(dir, "blocker"), "");
    process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = join(dir, "blocker", "nested");
    const run = await call("swarm_run_autonomous", base);
    assert.equal(run.status, "delivered", run.failure_reason);
    assert.equal(run.checkpoint_path, null);
    assert.match(run.notes.join("\n"), /Automatic checkpoint disabled/);
    assert.equal(existsSync(join(dir, "blocker", "nested")), false);
  });
});

describe("swarm_validate_plan", () => {
  it("reports every structural problem by path, then every rule problem, without installing anything", async (t) => {
    const { call, coordinator } = await env(t);
    const { swarm_id, suggested_plan } = await call("swarm_init", base);
    const broken = structuredClone(suggested_plan);
    broken.teams[0].specialists[0].count = "3";
    broken.surprise = true;
    delete broken.domain;
    const shape = await call("swarm_validate_plan", { swarm_id, plan: broken });
    assert.equal(shape.valid, false);
    assert.equal(shape.stage, "structure");
    for (const pattern of [/teams\[0\]\.specialists\[0\]\.count/, /domain/, /surprise/]) assert.match(shape.errors.join("\n"), pattern);

    const rules = structuredClone(suggested_plan);
    rules.swarm_id = "other";
    rules.teams[0].specialists[0].count = 9;
    rules.integration_order = ["copy", "copy", "ghost"];
    rules.gates.push(structuredClone(rules.gates[0]));
    const res = await call("swarm_validate_plan", { swarm_id, plan: rules });
    assert.equal(res.stage, "rules");
    const text = res.errors.join("\n");
    for (const pattern of [/different swarm/, /exceeding max_specialists_per_team \(8\)/, /unknown: ghost; repeated: copy/, /Duplicate gate_id/]) assert.match(text, pattern);
    assert.equal(res.limits.max_specialists_per_team, 8);
    assert.equal(coordinator.getSwarm(swarm_id).blackboard.plan, undefined);

    const good = await call("swarm_validate_plan", { swarm_id, plan: suggested_plan });
    assert.deepEqual([good.valid, good.errors], [true, []]);

    // Same defaults and unknown-field handling as swarm_plan.
    const sparse = { ...structuredClone(suggested_plan), typo: 1 };
    delete sparse.contracts; delete sparse.style_guide;
    const preview = await call("swarm_validate_plan", { swarm_id, plan: sparse });
    assert.equal(preview.valid, true, preview.errors.join());
    assert.match(preview.warnings.join("\n"), /Ignored by swarm_plan.*typo/);
    await call("swarm_plan", { plan: sparse });
    await call("swarm_spawn_team", { swarm_id });
    assert.match((await call("swarm_validate_plan", { swarm_id, plan: suggested_plan })).errors.join(), /frozen/);
  });

  it("rejects a plan for a swarm that an autonomous run manages, as swarm_plan does", async (t) => {
    const { call, raw, coordinator } = await env(t);
    const { swarm_id, suggested_plan } = await call("swarm_init", base);
    coordinator.getSwarm(swarm_id).events.push({ event_id: "e", timestamp: "", swarm_id, type: "autonomy_started", payload: {} } as never);
    const preview = await call("swarm_validate_plan", { swarm_id, plan: suggested_plan });
    const submitted = await raw("swarm_plan", { plan: suggested_plan });
    assert.deepEqual([preview.valid, submitted.error], [false, true]);
  });
});

it("reports the package version over MCP", async (t) => {
  const { client } = await env(t);
  assert.equal(client.getServerVersion()!.version, VERSION);
  assert.equal(VERSION, JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
});

describe("provider smoke runner", () => {
  it("only selects configured providers", () => {
    assert.deepEqual(configuredProviders({}), {});
    assert.deepEqual(Object.keys(configuredProviders({ OPENAI_API_KEY: "x", SMOKE_LOCAL_BASE_URL: "http://127.0.0.1:1" })), ["openai"]);
  });

  it("completes a capped autonomous mission through a loopback OpenAI-compatible endpoint", async (t) => {
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const text = JSON.parse(raw).messages.map((m: { content: string }) => m.content).join("\n");
      const reply = text.includes("REQUEST: PLAN") ? { action: "approve_suggested", rationale: "ok" }
        : text.includes("REQUEST: INTEGRATE") ? { action: "deliver", rationale: "ok", gate_results: [{ gate_id: "sentence_ready", passed: true }] }
        : text.includes("REQUEST: REVIEW") ? { verdict: "accept", feedback: [], rationale: "ok" }
        : text.includes("REQUEST: DECOMPOSE") ? { action: "dispatch_tasks", rationale: "ok", tasks: [
          { specialist_role: "writer", objective: "Write", output_spec: "JSON", acceptance: ["ok"] }] }
        : { status: "complete", deliverable: { sentence: "ok" }, assumptions: [], needs: [], self_check: { passed: true, notes: "" } };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ model: "local", choices: [{ finish_reason: "stop", message: { content: JSON.stringify(reply) } }],
        usage: { prompt_tokens: 100, completion_tokens: 20 } }));
    }).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    t.after(() => server.close());
    const { port } = server.address() as { port: number };
    const entry = configuredProviders({ SMOKE_LOCAL_BASE_URL: `http://127.0.0.1:${port}/v1`, SMOKE_LOCAL_MODEL: "local" }).local;
    const run = await smoke({ ...entry, context_window: 32_000 });
    assert.equal(run.status, "delivered", run.failure_reason ?? "");
    assert.ok(run.total_model_calls <= CAPS.max_model_calls);
  });
});

it("exposes trust problems, retry counts and partial flags through MCP", async t => {
  const { call } = await env(t, { gate: { gate_id: "ghost", passed: true } });
  const { swarm_id, suggested_plan } = await call("swarm_init", { ...base, minimum_gate_trust: "executable" });
  const preview = await call("swarm_validate_plan", { swarm_id, plan: suggested_plan });
  assert.equal(preview.valid, false);
  assert.match(preview.errors.join(), /minimum_gate_trust=executable/);
  const run = await call("swarm_run_autonomous", { ...base, partial_delivery: true });
  assert.equal(run.decision_retries, 2);
  assert.equal(run.partial_delivery.teams.length, 0);
  assert.equal(run.final.team_deliverables.length, 0);
  assert.equal((await call("swarm_status", { swarm_id: run.swarm_id })).decision_retries, 2);
  let job = await call("swarm_run_autonomous", { ...base, background: true, partial_delivery: true });
  while (!job.finished_at) {
    await new Promise(r => setTimeout(r, 5));
    job = await call("swarm_job_status", { job_id: job.job_id });
  }
  assert.equal(job.result.decision_retries, 2);
  assert.equal(job.result.partial, false);
  assert.equal(job.result.delivered, false);
  assert.doesNotMatch(JSON.stringify(job), /ghost/);
});
