import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import type { SwarmCoordinator } from "../src/swarm/coordinator.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MockAdapter } from "../src/adapters/mock.js";
import { createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";

function moduleSource(id: number) {
  return Array.from({ length: 8 }, (_, i) => `export function parseField${id}_${i}(row: Record<string, unknown>): string {
  const value = row["field_${i}"];
  if (typeof value !== "string" || !value.trim()) throw new TypeError("Missing field_${i}");
  return value.trim();
}`).join("\n\n");
}

export async function measure(count: number, observe?: (coordinator: SwarmCoordinator) => void, review_batch_size = 1, change?: boolean, review = false) {
  let stale = 0, dependents = 0;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bb-eff-"));
  const previous = process.env.BUILDING_BLOCKS_CHECKPOINT_DIR;
  process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = root;
  const checkpoint = { writes: 0, bytes: 0 };
  const open = fs.openSync, write = fs.writeFileSync, close = fs.closeSync;
  const filesWritten = new Set<number>();
  fs.openSync = (file, flags, mode) => {
    const fd = open(file, flags, mode);
    if (/^run\.json($|\.tmp-)/.test(path.basename(String(file)))) filesWritten.add(fd);
    return fd;
  };
  fs.writeFileSync = (file, data, options) => {
    write(file, data, options);
    if (typeof file === "number" && filesWritten.has(file)) {
      checkpoint.writes++;
      checkpoint.bytes += Buffer.byteLength(data);
    }
  };
  fs.closeSync = fd => { filesWritten.delete(fd); close(fd); };
  const calls: Record<string, { calls: number; input: number; output: number }> = {};
  let teams = 0, files = 0;
  const { registry } = createDefaultAdapterRegistry();
  registry.register(new MockAdapter("mock", async (req, _, ctx) => {
    const message = req.messages.at(-1)!.content[0];
    assert(message.type === "text");
    const kind = ctx.tier === "specialist" ? "SPECIALIST" : message.text.match(/# DECISION REQUEST: (\w+)/)![1];
    const context = kind === "SPECIALIST" ? {} : JSON.parse(message.text.split("# CONTEXT (JSON)\n")[1]);
    assert(!req.system.includes("# YOUR SPECIALISTS"), "The request lists the specialists once, and reviews don't need them.");
    let json;
    if (kind === "CHANGE_REVIEW") json = { findings: [] };
    else if (kind === "PLAN") json = { action: "approve_suggested", rationale: "Covers all modules" };
    else if (kind === "DECOMPOSE") {
      const size = Math.floor(count / 8) + Number(teams++ < count % 8);
      const needed = Object.values(context.upstream_artifacts as Record<string, { task_id: string }[]>).flat().map(a => a.task_id);
      const tasks = Array.from({ length: size }, (_, i) => {
        const agent = context.specialists[i % context.specialists.length];
        return { specialist_role: agent.role_id, agent_id: agent.agent_id,
          ...(change !== undefined && i > 0 ? { depends_on_local: [0] } : {}),
          // Leads are asked to name the upstream results that each task needs.
          ...(needed.length ? { depends_on: [needed[i % needed.length]] } : {}),
          objective: `Implement ${context.team_id} row validator ${i}`, output_spec: "TypeScript module",
          acceptance: ["Reject missing fields", "Trim valid strings"] };
      });
      json = { action: "dispatch_tasks", tasks, rationale: "Independent validators" };
    } else if (kind === "REVIEW") json = { verdict: "accept", feedback: [], rationale: "Validates required fields" };
    else if (kind === "REVIEW_BATCH") json = { reviews: context.tasks.map(({ task_id, attempt }: { task_id: string; attempt: number }) =>
      ({ task_id, attempt, verdict: "accept", feedback: [], rationale: "Validates required fields" })) };
    else if (kind === "SPECIALIST" && change !== undefined) {
      const [,team,number] = message.text.match(/YOUR TASK\nImplement (\S+) row validator (\d+)/)!;
      const marker = `Use ${team}/v2`;
      const producer = number === "0";
      const version = producer || message.text.includes(marker) ? 2 : 1;
      if (!producer) { dependents++; if (version === 1) stale++; }
      json = { status:"complete", deliverable: {path:`validators/${files++}.ts`,
        source:producer ? "export const normalize = (s:string) => s.trim()" : `import {normalize} from '${team}/v${version}'`},
        ...(producer && change ? { updates:[{kind:"interface_change",body:marker}] } : {}),
        assumptions:[],needs:[],self_check:{passed:true,notes:""} };
    }
    else if (kind === "SPECIALIST") json = { status: "complete", deliverable: { path: `validators/${files}.ts`, source: moduleSource(files++) },
      assumptions: [], needs: [], self_check: { passed: true, notes: "Checked blank input" } };
    else json = { action: "deliver", gate_results: context.gates.map(({ gate_id }: { gate_id: string }) => ({ gate_id, passed: true })),
      summary: "Integrated row validators", rationale: "All modules reviewed" };
    const totals = calls[kind] ??= { calls: 0, input: 0, output: 0 };
    totals.calls++;
    const text = JSON.stringify(json);
    totals.input += JSON.stringify(req).length / 4;
    totals.output += text.length / 4;
    return { text, json, usage: { input_tokens: 1600, output_tokens: 400 } };
  }));
  const { server, coordinator } = createBuildingBlocksServer({ adapters: registry });
  const client = new Client({ name: "efficiency", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    observe?.(coordinator);
    await Promise.all([server.connect(a), client.connect(b)]);
    const discovery = await client.listTools();
    const run = async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name: "swarm_run_autonomous", arguments: args }, undefined, { timeout: 3600000 });
      const text = (result.content as { text: string }[])[0].text;
      assert(!result.isError, text);
      return text;
    };
    const start = performance.now();
    const full = await run({
      ...(review ? { change_review: "full" } : {}),
      request: "Build a full-stack TypeScript application for validating inventory imports",
      profile_hint: "software_project", complexity: "XL", staffing: { target_teams: 8, target_specialists: count },
      limits: { ...(change === undefined ? {} : {communication:change}), review_batch_size, max_specialists_per_team: Math.max(8, Math.ceil(count / 8)) },
      models: { local: { provider: "mock", model: "local", tags: ["code", "reasoning", "general"], cost_tier: 1 } },
      model_bindings: { tiers: { orchestrator: "local", team_lead: "local", specialist: "local" } },
      budgets: { token_budget_total: 10000000, cost_ceiling: 10000 }, max_model_calls: 2000,
      checkpoint_path: "run.json", skip_validation_pings: true,
    });
    const ms = Math.round(performance.now() - start);
    const data = JSON.parse(full);
    assert.equal(data.status, "delivered", JSON.stringify([data.failure_reason, data.top_issues, data.notes]));
    assert.equal(files, count);
    if (review_batch_size === 1) assert.equal(data.total_model_calls, count * 2 + 10 + (calls.CHANGE_REVIEW?.calls ?? 0));
    else {
      const ceiling = Array.from({ length: 8 }, (_, i) =>
        Math.ceil((Math.floor(count / 8) + Number(i < count % 8)) / review_batch_size)).reduce((a, b) => a + b);
      assert.ok(data.total_model_calls <= count + 10 + ceiling, "Review call ceiling exceeded");
    }
    assert.ok(checkpoint.writes > 0);
    const summary = await run({ swarm_id: data.swarm_id, result_mode: "summary" });
    assert.equal(JSON.parse(summary).has_final, true);
    assert.ok(checkpoint.bytes < count * 140_000, `Excessive checkpoint writes: ${checkpoint.bytes} bytes`);
    assert.deepEqual(fs.readdirSync(root).sort(), ["run.json", "run.json.lock"]);
    const input = Object.values(calls).reduce((n, c) => n + c.input, 0);
    if (change !== undefined) {
      assert.equal(dependents,count-8);
      assert.equal(stale,change ? 0 : dependents);
    }
    return { tasks: count, omissions: data.change_review?.omitted, change, dependents, stale, review_batch_size, calls, input, input_per_task: input / count, total: data.total_model_calls, full: full.length / 4,
      summary: summary.length / 4,
      discovery: JSON.stringify(discovery).length / 4, checkpoint, ms };
  } finally {
    fs.openSync = open;
    fs.writeFileSync = write;
    fs.closeSync = close;
    if (previous === undefined) delete process.env.BUILDING_BLOCKS_CHECKPOINT_DIR;
    else process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = previous;
    await client.close();
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log("Approximate tokens (serialized chars / 4), including normalized request schemas. Time covers the full run.");
  if (process.argv.includes("--review")) {
    for (const n of [46, 400]) {
      const result = await measure(n, undefined, 1, undefined, true);
      assert.equal(result.omissions, 0);
      console.log(n, result.calls.CHANGE_REVIEW, "omissions", result.omissions, "ms", Math.round(result.ms));
    }
  } else if (process.argv.includes("--change")) {
    for (const n of [46,400]) for (const enabled of [false,true]) console.log(JSON.stringify(await measure(n,undefined,1,enabled)));
  } else for (const size of [1, 4]) {
    const small = await measure(46, undefined, size);
    console.log(JSON.stringify(small));
    if (process.argv.includes("--large")) {
      console.log(JSON.stringify(await measure(100, undefined, size)));
      const large = await measure(400, undefined, size);
      console.log(JSON.stringify(large));
      assert(large.input_per_task <= small.input_per_task * 1.1, "Input per task grew over 10%");
    }
  }
}
