import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MockAdapter } from "../src/adapters/mock.js";
import { createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { trackSecretEnvVar } from "../src/security.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { panelRecord } from "../src/viewer/panel.js";
import { LiveViewer, viewerMode, viewerRecord, type LiveViewerOptions } from "../src/viewer/live.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MODEL = { provider: "mock", model: "mock-fast" };

const PANELS = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } };

async function session(viewer?: LiveViewerOptions, capabilities = {}) {
  const { registry } = createDefaultAdapterRegistry();
  registry.register(new MockAdapter("mock", () => ({ text: "{}", json: {} })));
  const { server, coordinator } = createBuildingBlocksServer({ adapters: registry, viewer: viewer && { log: () => {}, ...viewer } });
  const client = new Client({ name: "viewer-test", version: "1" }, { capabilities });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await server.connect(far);
  await client.connect(near);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
    assert(!res.isError, res.content[0].text);
    return JSON.parse(res.content[0].text);
  };
  const init = (request = "Build a small parser", extra = {}) =>
    call("swarm_init", { request, profile_hint: "software_project", specialist_model: MODEL, skip_validation_pings: true, ...extra });
  const live = async (id: string, since = -1) =>
    JSON.parse(((await client.readResource({ uri: `swarm://${id}/live/${since}` })).contents[0] as { text: string }).text);
  return { client, coordinator, call, init, live, close: () => client.close() };
}

function get(url: string, options: http.RequestOptions = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    http.request(url, options, res => {
      let body = "";
      res.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    }).on("error", reject).end();
  });
}

/** Reads server-sent events one at a time. */
async function follow(url: string) {
  const items: any[][] = [];
  let wake = () => {}, ended = false, buffer = "";
  const req = http.get(url + "events");
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => req.on("response", resolve).on("error", reject));
  req.on("error", () => {});
  res.setEncoding("utf8").on("data", chunk => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf("\n\n")) >= 0; buffer = buffer.slice(end + 2)) items.push(JSON.parse(buffer.slice(6, end)));
    wake();
  }).on("close", () => { ended = true; wake(); }).on("error", () => {});
  return {
    async next() {
      while (!items.length && !ended) await new Promise<void>(resolve => { wake = resolve; });
      return items.shift();
    },
    close: () => req.destroy(),
  };
}

describe("Live viewer", () => {
  it("opens the page for the first swarm and links it from tool results", async t => {
    const opened: string[] = [];
    const s = await session({ mode: "open", open: url => opened.push(url) });
    try {
      const first = await s.init();
      assert.match(first.viewer_url, /^http:\/\/127\.0\.0\.1:\d+\/[\w-]{43}\/$/);
      assert.deepEqual(opened, [first.viewer_url]);
      const page = await get(first.viewer_url);
      assert.equal(page.status, 200);
      assert.match(page.body, /<body data-live>/);
      assert.match(String(page.headers["content-security-policy"]), /script-src 'sha256-/);
      assert.equal(page.headers["referrer-policy"], "no-referrer");
      assert.equal((await s.call("swarm_status", { swarm_id: first.swarm_id })).viewer_url, first.viewer_url);
      // A second swarm shows up in the page that is already open.
      const events = await follow(first.viewer_url);
      await events.next();
      // Past the pause that covers a browser still starting.
      let later = 60_000;
      const now = performance.now.bind(performance);
      t.mock.method(performance, "now", () => now() + later);
      const second = await s.init("Build a second parser");
      assert.equal(second.viewer_url, first.viewer_url);
      assert.equal(opened.length, 1);
      assert.deepEqual((await events.next())!.map(item => item.id), [first.swarm_id, second.swarm_id]);
      // With the page closed, the next swarm opens it again.
      events.close();
      while (await events.next());
      await new Promise(resolve => setTimeout(resolve, 50));
      later *= 2;
      await s.init("Build a third parser");
      assert.equal(opened.length, 2);
    } finally { await s.close(); }
  });

  it("pushes changes and serves the current record", async () => {
    const s = await session({ mode: "link", open: () => assert.fail("link mode must not open a browser") });
    try {
      const { swarm_id, viewer_url, suggested_plan } = await s.init();
      const events = await follow(viewer_url);
      const [before] = (await events.next())!;
      assert.equal(before.id, swarm_id);
      assert.equal(before.title, "Build a small parser");
      await s.call("swarm_plan", { plan: suggested_plan });
      const team = suggested_plan.teams[0].team_id;
      await s.call("swarm_spawn_team", { swarm_id, team_id: team });
      let after = before;
      while (after.version < before.version + 2) [after] = (await events.next())!;
      const { run, version } = JSON.parse((await get(`${viewer_url}run?id=${swarm_id}`)).body);
      assert.equal(version, after.version);
      assert.equal(run.swarm_id, swarm_id);
      assert.ok(run.teams[team].specialists.length > 0);
      events.close();
    } finally { await s.close(); }
  });

  it("leaves prompts, references and secrets out of the record", async () => {
    process.env.VIEWER_TEST_KEY = "viewer-test-secret-value-123456";
    trackSecretEnvVar("VIEWER_TEST_KEY");
    const s = await session({ mode: "link" });
    try {
      const { swarm_id, viewer_url } = await s.init("Use viewer-test-secret-value-123456 to build it", {
        reference_material: ["REFERENCE_TEXT"],
      });
      const { body } = await get(`${viewer_url}run?id=${swarm_id}`);
      assert.match(body, /to build it/);
      assert.doesNotMatch(body, /viewer-test-secret-value|REFERENCE_TEXT|"system_prompt"/);
      const events = await follow(viewer_url);
      assert.doesNotMatch((await events.next())![0].title, /viewer-test-secret/);
      events.close();
    } finally { delete process.env.VIEWER_TEST_KEY; await s.close(); }
  });

  it("names the fields it sends from finished work", async () => {
    const s = await session();
    try {
      const { swarm_id } = await s.init();
      const sw = s.coordinator.getSwarm(swarm_id);
      const body = "SECRET_WORK";
      const task = { task_id: "t1", agent_id: "a1", team_id: "x", status: "awaiting_review", reviews: [], raw_text: body, prompt_used: body,
        spec: { objective: "Write it", output_spec: body, acceptance: [body], inputs: { body } }, workspace_changes: { untrusted_diff: body },
        envelope: { status: "complete", source_code: body, deliverable: { body }, self_check: { passed: true, notes: "ok", extra: body } } };
      const artifact = { task_id: "t1", deliverable: body, objective: body };
      Object.assign(sw, { tasks: { t1: task }, artifacts: { t1: { ...artifact, objective: "Write it", version: 1 } },
        reference_material: [body], final: { status: "delivered", summary: body, gate_results: [], pull_request: { body },
          team_deliverables: [{ team_id: "x", summary: body, artifacts: [artifact] }] } });
      const record = viewerRecord(sw) as any;
      assert.doesNotMatch(JSON.stringify(record), /SECRET_WORK/);
      // Still enough for the page's integrity checks.
      const { derive } = await import("../viewer/observability.js" as string);
      assert.ok(derive(record).flags.some((flag: { id: string }) => flag.id === "unreviewed-merged"));
    } finally { await s.close(); }
  });

  it("reports model activity that has no checkpoint", async () => {
    const s = await session({ mode: "link" });
    try {
      const { swarm_id, viewer_url } = await s.init();
      const events = await follow(viewer_url);
      const [before] = (await events.next())!;
      const coordinator = s.coordinator as any;
      coordinator.emit(coordinator.getSwarm(swarm_id), "model_call_started", { alias: "mock" });
      const [after] = (await events.next())!;
      assert.ok(after.version > before.version);
      assert.match((await get(`${viewer_url}run?id=${swarm_id}`)).body, /model_call_started/);
      events.close();
    } finally { await s.close(); }
  });

  it("sends the latest list to a slow page once it drains, and forgets dropped swarms", async () => {
    const swarms = new Map([["a", { request: "A", phase: "PLAN" }]]);
    const viewer = new LiveViewer({ getSwarm: id => swarms.get(id) as any, listSwarms: () => [...swarms.keys()] }, { mode: "link", log: () => {} }) as any;
    try {
      viewer.changed("a");
      await viewer.url();
      const sent: string[] = [];
      const page = Object.assign(new EventEmitter(), { writableNeedDrain: true, write: (text: string) => sent.push(text), end() {} });
      viewer.pages.add(page);
      swarms.get("a")!.phase = "DELIVER";
      viewer.changed("a");
      while (!page.listenerCount("drain")) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(sent.length, 0);
      page.writableNeedDrain = false;
      page.emit("drain");
      while (!sent.length) await new Promise(resolve => setTimeout(resolve, 10));
      assert.match(sent[0], /DELIVER/);
      viewer.pages.clear();
      swarms.clear();
      swarms.set("b", { request: "B", phase: "PLAN" });
      viewer.changed("b");
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual([...viewer.versions.keys()], ["b"]);
    } finally { viewer.close(); }
  });

  it("offers a chat panel on the tools that start a swarm", async () => {
    const s = await session({ mode: "link" }, PANELS);
    try {
      const { tools } = await s.client.listTools();
      const withPanel = tools.filter(tool => (tool._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri);
      assert.deepEqual(withPanel.map(tool => tool.name).sort(), ["swarm_init", "swarm_resume", "swarm_run_autonomous", "swarm_watch"]);
      const uri = (withPanel[0]._meta!.ui as { resourceUri: string }).resourceUri;
      const [page] = (await s.client.readResource({ uri })).contents as { mimeType: string; text: string }[];
      assert.equal(page.mimeType, "text/html;profile=mcp-app");
      assert.match(page.text, /^<!doctype html>/);
    } finally { await s.close(); }
    const off = await session({ mode: "off" }, PANELS);
    try {
      assert.ok((await off.client.listTools()).tools.every(tool => !tool._meta?.ui));
    } finally { await off.close(); }
  });

  it("gives the panel a small redacted record, and only a version when nothing changed", async () => {
    process.env.PANEL_TEST_KEY = "panel-test-secret-value-123456";
    trackSecretEnvVar("PANEL_TEST_KEY");
    const s = await session({ mode: "link" }, PANELS);
    try {
      const { swarm_id, viewer_url } = await s.init("Build it. " + "x".repeat(175) + " panel-test-secret-value-123456");
      const sw = s.coordinator.getSwarm(swarm_id);
      Object.assign(sw.tasks, { t1: { task_id: "t1", agent_id: "a", team_id: "x", status: "accepted", raw_text: "SECRET_WORK",
        spec: { objective: "Write it", output_spec: "SECRET_WORK" }, envelope: { deliverable: "SECRET_WORK" },
        reviews: [{ verdict: "accept", feedback: [], timestamp: "2026-01-01" }] } });
      const first = await s.live(swarm_id);
      assert.equal(first.viewer_url, viewer_url);
      assert.equal(first.run.tasks.t1.spec.objective, "Write it");
      assert.equal(first.run.request.length, 200);
      // Neither the secret nor the part of it that would fit before the cut.
      assert.doesNotMatch(JSON.stringify(first), /SECRET_WORK|panel-test|system_prompt/);
      assert.deepEqual(await s.live(swarm_id, first.version), { version: first.version });
      (s.coordinator as any).emit(sw, "contract_changed", { body: "x" });
      assert.ok((await s.live(swarm_id, first.version)).version > first.version);
      await assert.rejects(s.live("sw_missing"));
    } finally { delete process.env.PANEL_TEST_KEY; await s.close(); }
  });

  it("follows a background job to its swarm", async () => {
    const s = await session({ mode: "link" }, PANELS);
    try {
      const { job_id } = await s.call("swarm_run_autonomous", { request: "Build a parser", background: true, specialist_model: MODEL });
      let state = await s.live(job_id);
      for (let i = 0; !state.run && i < 300; i++) { await new Promise(resolve => setTimeout(resolve, 10)); state = await s.live(job_id); }
      assert.equal(state.run?.request, "Build a parser", JSON.stringify(state));
    } finally { await s.close(); }
  });

  it("keeps the job's outcome next to the state of a swarm it continued", async () => {
    const s = await session({ mode: "link" }, PANELS);
    try {
      const { swarm_id } = await s.init();
      // This client has no sampling, so the continuation fails.
      const { job_id } = await s.call("swarm_run_autonomous", { swarm_id, background: true });
      let job = { status: "queued" };
      for (let i = 0; ["queued", "running"].includes(job.status) && i < 300; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
        job = await s.call("swarm_job_status", { job_id });
      }
      assert.equal(job.status, "failed");
      const state = await s.live(job_id);
      assert.equal(state.job, "failed");
      assert.ok(state.reason);
      assert.equal(state.run.swarm_id, swarm_id);
      const { run, ...rest } = await s.live(job_id, state.version);
      assert.equal(run, undefined);
      assert.equal(rest.job, "failed");
    } finally { await s.close(); }
  });

  it("shows the model that did the work", async () => {
    const s = await session();
    try {
      const { swarm_id } = await s.init();
      const sw = s.coordinator.getSwarm(swarm_id);
      const { graph } = await import("../viewer/graph.js" as string);
      const member = { agent_id: "a", title: "A", status: "idle", resolved_alias: "specialist_default" };
      Object.assign(sw.teams, { x: { team_id: "x", name: "X", lead: { ...member, agent_id: "l" }, specialists: [member] } });
      Object.assign(sw.tasks, { t1: { task_id: "t1", agent_id: "a", team_id: "x", status: "accepted", reviews: [], spec: { objective: "Write it" },
        produced_by: { alias: "other", provider: "p", model_used: "fallback-model" } } });
      assert.equal(graph(panelRecord(sw)).nodes.find((node: { id: string }) => node.id === "a").model, "fallback-model");
    } finally { await s.close(); }
  });

  it("opens the browser only if the chat client shows no panel", async () => {
    for (const shown of [true, false]) {
      const opened: string[] = [];
      const s = await session({ mode: "open", open: url => opened.push(url), panelWaitMs: 100 }, PANELS);
      try {
        const { swarm_id } = await s.init();
        assert.equal(opened.length, 0);
        if (shown) await s.live(swarm_id);
        await new Promise(resolve => setTimeout(resolve, 250));
        assert.equal(opened.length, shown ? 0 : 1);
        if (!shown) continue;
        // That panel says nothing about the next swarm.
        await s.init("Build a second parser");
        await s.live(swarm_id);
        await new Promise(resolve => setTimeout(resolve, 250));
        assert.equal(opened.length, 1);
      } finally { await s.close(); }
    }
  });

  it("answers only loopback requests that carry the token", async () => {
    const s = await session({ mode: "link" });
    try {
      const { swarm_id, viewer_url } = await s.init();
      const { origin, port } = new URL(viewer_url);
      for (const target of [`${origin}/`, `${origin}/run?id=${swarm_id}`, `${origin}/${"x".repeat(43)}/`, `${viewer_url.slice(0, -1)}`, `${viewer_url}run/x`, `${viewer_url}../run`]) {
        assert.equal((await get(target)).status, 404, target);
      }
      assert.equal((await get(`${viewer_url}run?id=sw_missing`)).status, 404);
      for (const Host of [`evil.example:${port}`, `localhost:${port}`, "127.0.0.1"]) {
        assert.equal((await get(viewer_url, { headers: { Host } })).status, 404, Host);
      }
      for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) assert.equal((await get(viewer_url, { method })).status, 405);
      const run = await get(`${viewer_url}run?id=${swarm_id}`, { headers: { Origin: "https://evil.example" } });
      assert.equal(run.headers["access-control-allow-origin"], undefined);
      assert.equal(run.headers["cross-origin-resource-policy"], "same-origin");
    } finally { await s.close(); }
  });

  it("stops with the MCP session", async () => {
    const s = await session({ mode: "link" });
    const { viewer_url } = await s.init();
    const events = await follow(viewer_url);
    await events.next();
    await s.close();
    assert.equal(await events.next(), undefined);
    await assert.rejects(get(viewer_url));
  });

  it("links a background run before its swarm exists", async () => {
    const s = await session({ mode: "link" });
    try {
      const job = await s.call("swarm_run_autonomous", { request: "Build a parser", background: true, specialist_model: MODEL });
      assert.equal((await get(job.viewer_url)).status, 200);
      await s.call("swarm_job_cancel", { job_id: job.job_id });
    } finally { await s.close(); }
  });

  it("keeps the swarm running when the browser can't open", async () => {
    const s = await session({ mode: "open", open: () => { throw new Error("no browser"); } });
    try { assert.ok((await s.init()).viewer_url); } finally { await s.close(); }
  });

  it("does nothing when off", async () => {
    for (const viewer of [undefined, { mode: "off" as const, open: () => assert.fail("must not open") }]) {
      const s = await session(viewer);
      try { assert.ok(!("viewer_url" in await s.init())); } finally { await s.close(); }
    }
  });

  it("chooses a mode from the environment", () => {
    assert.equal(viewerMode({}, "win32"), "open");
    assert.equal(viewerMode({}, "darwin"), "open");
    assert.equal(viewerMode({}, "linux"), "link");
    assert.equal(viewerMode({ DISPLAY: ":0" }, "linux"), "open");
    assert.equal(viewerMode({ CI: "true" }, "win32"), "link");
    assert.equal(viewerMode({ SSH_CONNECTION: "x" }, "darwin"), "link");
    assert.equal(viewerMode({ BUILDING_BLOCKS_VIEWER: " OFF " }, "win32"), "off");
    assert.equal(viewerMode({ BUILDING_BLOCKS_VIEWER: "link" }, "win32"), "link");
    assert.throws(() => viewerMode({ BUILDING_BLOCKS_VIEWER: "no" }, "win32"), /BUILDING_BLOCKS_VIEWER/);
  });

  it("lets the stdio server exit while a page is connected", { timeout: 30_000 }, async () => {
    const child = spawn(process.execPath, [path.join(ROOT, "node_modules/tsx/dist/cli.mjs"), path.join(ROOT, "src/index.ts")], {
      cwd: ROOT, stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, BUILDING_BLOCKS_VIEWER: "link" },
    });
    try {
      const exited = new Promise(resolve => child.on("exit", resolve));
      let out = "";
      const reply = new Promise<any>(resolve => child.stdout.setEncoding("utf8").on("data", chunk => {
        out += chunk;
        for (const line of out.split("\n").slice(0, -1)) { const message = JSON.parse(line); if (message.id === 2) resolve(message); }
      }));
      const send = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
      send({ id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
      send({ method: "notifications/initialized" });
      send({ id: 2, method: "tools/call", params: { name: "swarm_init", arguments: { request: "Build a parser",
        specialist_model: { provider: "openai_compatible", model: "none", base_url: "http://127.0.0.1:9" }, skip_validation_pings: true } } });
      const text = (await reply).result.content[0].text;
      const { viewer_url } = JSON.parse(text);
      assert.ok(viewer_url, text);
      const events = await follow(viewer_url);
      await events.next();
      child.stdin.end();
      await exited;
      assert.equal(await events.next(), undefined);
    } finally { child.kill(); }
  });

  it("ships the pages in the package", () => {
    const { files } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    assert.ok(files.includes("viewer/index.html") && files.includes("viewer/panel.html"));
  });
});
