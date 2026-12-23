import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { request } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CreateMessageRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { testSigner } from "./approver.js";
import { startGateway, workerEnv, type GatewayOptions } from "../src/gateway/http.js";

const tokens = { alpha: randomUUID(), beta: randomUUID() };
async function setup(t: TestContext, opts: Partial<GatewayOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "bb-gateway-"));
  const gw = await startGateway({ root, port: 0, tokens, ...opts });
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.allSettled(clients.map(c => c.close()));
    await gw.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const headers = (key: string) => ({ Authorization: "Bearer " + key });
  const connect = async (key: string) => {
    const client = new Client({ name: "loopback-test", version: "1" }, { capabilities: { sampling: {} } });
    clients.push(client);
    const requests: string[] = [];
    client.setRequestHandler(CreateMessageRequestSchema, async req => {
      requests.push(JSON.stringify(req));
      return {
        role: "assistant", model: "local-test", content: { type: "text", text: JSON.stringify({
          status: "complete", deliverable: { ok: true }, assumptions: [], needs: [],
          self_check: { passed: true, notes: "ok" },
        }) },
      };
    });
    const transport = new StreamableHTTPClientTransport(gw.url, { requestInit: { headers: headers(key) } });
    await client.connect(transport, { timeout: 12000 });
    assert.ok(transport.sessionId);
    const call = async (name: string, args: Record<string, unknown>, error = false) => {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 12000 });
      assert.equal(!!result.isError, error, JSON.stringify(result.content).slice(0, 600));
      return JSON.parse((result.content as { text: string }[])[0].text);
    };
    return { client, transport, call, requests };
  };
  return { gw, connect, headers, root };
}

test("HTTP rejects absent, duplicate and weak credentials at startup", async () => {
  for (const invalid of [{}, { user: "short" }, { a: tokens.alpha, b: tokens.alpha }, { "../": tokens.beta }]) {
    await assert.rejects(startGateway({ tokens: invalid, root: ".", port: 0 }), /bearer|tenants/);
  }
});

test("HTTP workers get the approver keys and no other settings", () => {
  const before = process.env.BUILDING_BLOCKS_APPROVERS;
  try {
    process.env.BUILDING_BLOCKS_APPROVERS = "ann:key";
    assert.equal(workerEnv("x").BUILDING_BLOCKS_APPROVERS, "ann:key");
    delete process.env.BUILDING_BLOCKS_APPROVERS;
    assert.deepEqual(Object.keys(workerEnv("x")), ["SystemRoot", "BUILDING_BLOCKS_CHECKPOINT_DIR"]);
    process.env.BUILDING_BLOCKS_TOOLS = "autonomous";
    try { assert.equal(workerEnv("x").BUILDING_BLOCKS_TOOLS, "autonomous"); } finally { delete process.env.BUILDING_BLOCKS_TOOLS; }
  } finally {
    if (before !== undefined) process.env.BUILDING_BLOCKS_APPROVERS = before;
  }
});

test("HTTP sessions apply the approver keys", async t => {
  const before = process.env.BUILDING_BLOCKS_APPROVERS;
  t.after(() => {
    if (before === undefined) delete process.env.BUILDING_BLOCKS_APPROVERS;
    else process.env.BUILDING_BLOCKS_APPROVERS = before;
  });
  const { connect } = await setup(t);
  // A session refuses to start with bad keys, so it did read them.
  process.env.BUILDING_BLOCKS_APPROVERS = "not a key";
  await assert.rejects(connect(tokens.alpha));
  process.env.BUILDING_BLOCKS_APPROVERS = (await testSigner()).config;
  await connect(tokens.beta);
});

test("HTTP restricts requests before spawning a worker", async t => {
  const { gw, headers } = await setup(t);
  assert.equal(gw.url.hostname, "127.0.0.1");
  const auth = headers(tokens.alpha);
  assert.equal((await fetch(gw.url)).status, 401);
  assert.equal((await fetch(gw.url, { headers: headers(randomUUID()) })).status, 401);
  assert.equal((await fetch(gw.url, { headers: { ...auth, Origin: "https://other.invalid" } })).status, 403);
  assert.equal((await fetch(gw.url.href + "?x", { headers: auth })).status, 404);
  assert.equal((await fetch(gw.url, { method: "POST", headers: auth, body: "{}" })).status, 415);
  const post = (body: string) => fetch(gw.url, {
    method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body,
  });
  for (const body of ["[", "[]", "{}"]) assert.equal((await post(body)).status, 400);
  const probe = (headers: Record<string, string>) => new Promise<number | undefined>((resolve, reject) => {
    const req = request(gw.url, { method: "POST", headers: { ...auth, "Content-Type": "application/json", ...headers } },
      res => { res.resume(); resolve(res.statusCode); });
    req.once("error", reject);
    req.end();
  });
  assert.equal(await probe({ "Content-Length": "1048577" }), 413);
  assert.equal(await probe({ Host: "untrusted.invalid" }), 403);
  assert.equal(gw.activeSessions, 0);
});

const init = {
  request: "Build a reporting API", profile_hint: "software_project", complexity: "S",
  models: {}, model_bindings: { tiers: { orchestrator: "host", team_lead: "host", specialist: "host" } },
  checkpoint_path: "demo.json",
};

test("real HTTP MCP clients isolate sessions, tenant checkpoints, messages and sampling", async t => {
  const { gw, connect, root, headers } = await setup(t, { perTenant: 1 });
  const a = await connect(tokens.alpha);
  assert.ok((await a.client.listTools()).tools.some(tool => tool.name === "swarm_init"));
  const id = a.transport.sessionId!;
  for (const method of ["GET", "POST", "DELETE"]) {
    assert.equal((await fetch(gw.url, { method, headers: {
      ...headers(tokens.beta), "mcp-session-id": id,
    } })).status, 404);
  }
  await assert.rejects(connect(tokens.alpha), { code: 429 });
  const b = await connect(tokens.beta);
  const { swarm_id, suggested_plan } = await a.call("swarm_init", init);
  assert.ok(swarm_id);
  await b.call("swarm_status", { swarm_id }, true);
  await b.call("swarm_resume", { checkpoint_path: "demo.json" }, true);
  for (const path of ["../outside.json", "folder/sub.json", "aux.json", "a:b.json"]) {
    assert.match((await b.call("swarm_init", { ...init, checkpoint_path: path }, true)).error, /plain/);
  }
  await b.call("swarm_init", { request: "API", specialist_model: { provider: "openai", model: "external" } }, true);
  assert.notEqual((await b.call("swarm_init", init)).swarm_id, swarm_id);
  assert.equal(readdirSync(root).filter(name => readdirSync(join(root, name)).includes("demo.json")).length, 2);
  await a.call("swarm_plan", { plan: suggested_plan });
  const [team] = (await a.call("swarm_spawn_team", { swarm_id })).spawned;
  const msg = { swarm_id, from: "orchestrator", to: team.lead.agent_id, body: "probe" };
  assert.match((await a.call("swarm_message", msg, true)).error, /user sender/);
  await a.call("swarm_message", { ...msg, from: "user", to: "orchestrator" });
  const result = await a.call("swarm_dispatch", {
    swarm_id, team_id: team.team_id, specialist_role: team.specialists[0].role_id,
    task: { objective: "Produce an artifact", output_spec: "JSON", acceptance: ["present"] },
  });
  assert.equal(result.status, "awaiting_review", JSON.stringify(result.error));
  assert.equal(a.requests.length, 1);
  assert.ok(!a.requests[0].includes(tokens.alpha));
  assert.equal(b.requests.length, 0);
  await a.transport.terminateSession();
  assert.equal(gw.activeSessions, 1);
  assert.equal((await fetch(gw.url, { headers: { ...headers(tokens.alpha), "mcp-session-id": id } })).status, 404);
});

test("same-tenant sessions require checkpoint handoff and cannot share live state", async t => {
  const { gw, connect } = await setup(t);
  const first = await connect(tokens.alpha);
  const second = await connect(tokens.alpha);
  const { swarm_id } = await first.call("swarm_init", init);
  await second.call("swarm_status", { swarm_id }, true);
  const args = { checkpoint_path: init.checkpoint_path };
  assert.match((await second.call("swarm_resume", args, true)).error, /locked/);
  await first.transport.terminateSession();
  for (let i = 0; i < 100 && gw.workerCount > 1; i++) await delay(30);
  assert.equal(gw.workerCount, 1);
  assert.equal((await second.call("swarm_resume", args)).swarm_id, swarm_id);
  assert.equal(second.requests.length, 0);
});

test("idle workers expire and are removed", async t => {
  const { gw, connect } = await setup(t, { idleMs: 3000 });
  const a = await connect(tokens.alpha);
  await a.client.close();
  for (let i = 0; i < 80 && gw.activeSessions; i++) await delay(100);
  assert.equal(gw.activeSessions, 0);
});
