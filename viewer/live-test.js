// Checks the live page in a real browser against the built server with a mock
// provider. Run `npm run build` in the repository root first.
// Pass a folder to save screenshots.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "playwright-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDefaultAdapterRegistry } from "../dist/adapters/index.js";
import { MockAdapter } from "../dist/adapters/mock.js";
import { createBuildingBlocksServer } from "../dist/server.js";

const shots = process.argv[2];
const checkpoints = mkdtempSync(join(tmpdir(), "building-blocks-viewer-"));
process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = checkpoints;
const { registry } = createDefaultAdapterRegistry();
registry.register(
  new MockAdapter("mock", async (req, _, ctx) => {
    await wait(300 + Math.random() * 1200);
    const text = req.messages.at(-1).content[0].text;
    const kind =
      ctx.tier === "specialist"
        ? "SPECIALIST"
        : text.match(/# DECISION REQUEST: (\w+)/)[1];
    const context =
      kind === "SPECIALIST"
        ? {}
        : JSON.parse(text.split("# CONTEXT (JSON)\n")[1]);
    const json = {
      PLAN: () => ({ action: "approve_suggested", rationale: "Covers the request" }),
      DECOMPOSE: () => ({
        action: "dispatch_tasks",
        rationale: "Independent parts",
        tasks: context.specialists.map((a, i) => ({
          specialist_role: a.role_id,
          agent_id: a.agent_id,
          objective: `Build part ${i + 1} of ${context.team_id}`,
          output_spec: "TypeScript module",
          acceptance: ["Has tests"],
          ...(i ? { depends_on_local: [0] } : {}),
        })),
      }),
      REVIEW: () => ({ verdict: "accept", feedback: [], rationale: "Meets the criteria" }),
      FOLLOW_UP: () => ({ action: "team_complete", rationale: "Done" }),
      INTEGRATE: () => ({
        action: "deliver",
        rationale: "All teams finished",
        gate_results: context.gates.map((g) => ({ gate_id: g.gate_id, passed: true, notes: "Checked" })),
      }),
      SPECIALIST: () => ({
        status: "complete",
        deliverable: { summary: "Finished" },
        updates: [{ kind: "interface_change", body: "The parser now returns null for blank rows." }],
        assumptions: [],
        needs: [],
        self_check: { passed: true, notes: "" },
      }),
    }[kind]();
    return { text: JSON.stringify(json), json };
  }),
);
const opened = [];
const { server } = createBuildingBlocksServer({
  adapters: registry,
  viewer: { mode: "open", open: (url) => opened.push(url), log: () => {} },
});
const client = new Client({ name: "viewer-check", version: "1" });
const [near, far] = InMemoryTransport.createLinkedPair();
await server.connect(far);
await client.connect(near);
const call = async (name, args) => {
  const res = await client.callTool({ name, arguments: args });
  assert(!res.isError, res.content[0].text);
  return JSON.parse(res.content[0].text);
};
const start = (request) =>
  call("swarm_run_autonomous", {
    request,
    background: true,
    profile_hint: "software_project",
    models: { mock: { provider: "mock", model: "mock-fast" } },
    model_bindings: {
      tiers: { orchestrator: "mock", team_lead: "mock", specialist: "mock" },
    },
  });
const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL || "msedge",
});
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  const shot = (name) =>
    shots && page.screenshot({ path: `${shots}/${name}.png` });
  const text = (selector) => page.locator(selector).textContent();
  const until = (selector, value, timeout = 20000) =>
    page.waitForFunction(
      ([s, v]) => document.querySelector(s).textContent.includes(v),
      [selector, value],
      { timeout },
    );

  const first = await start("Build a CSV import tool");
  while (!opened.length) await wait(20);
  assert.equal(opened[0], first.viewer_url);
  await page.goto(opened[0]);
  await until("#state", "Live");
  const id = await text("#run span");
  assert.match(id, /^sw_/);
  await page.waitForFunction(() => document.querySelectorAll(".node").length > 5);
  await page.locator(".status.active").first().waitFor({ state: "attached" });
  await shot("live-default");
  // The reader's own view survives updates.
  await page.click("#map");
  await wait(2500);
  assert.equal(await page.locator("#canvas").isVisible(), true);
  await shot("live-graph");
  await page.click("#work");
  // A later swarm takes over, and the menu goes back to the first one.
  const count = await page.locator(".node").count();
  const second = await start("Write release notes");
  await page.waitForFunction((old) => document.querySelector("#run span").textContent !== old, id);
  await page.click("#run");
  await shot("live-menu");
  assert.equal(await page.locator("#menu button").count(), 2);
  await page.locator("#menu button", { hasText: "CSV import" }).click();
  await until("#run span", id);
  assert.ok((await page.locator(".node").count()) >= count);
  // Pausing stops updates and resuming catches up.
  await page.click("#pause");
  const calls = await text("#stats");
  await wait(2500);
  assert.equal(await text("#stats"), calls);
  assert.equal(await text("#state"), "Paused");
  await page.click("#pause");
  await until("#state", "Live");
  await page.waitForFunction((old) => document.querySelector("#stats").textContent !== old, calls);
  await until("#run small", "DELIVER", 60000);
  await shot("live-done");
  // One record per change, even when it is newer than the list, and a swarm
  // picked while another loads still appears.
  let fetches = 0;
  await page.route("**/run?id=*", async (route) => {
    fetches++;
    const response = await route.fetch();
    const body = await response.json();
    body.version += 1000;
    await wait(400);
    await route.fulfill({ response, json: body });
  });
  const pick = async (title) => {
    await page.click("#run");
    await page.locator("#menu button", { hasText: title }).click();
  };
  await pick("release notes");
  await pick("CSV import");
  await until("#run span", id);
  await page.waitForFunction((v) => document.querySelector("#run small").textContent === v, "DELIVER");
  await wait(1500);
  assert.ok(fetches <= 3, `${fetches} fetches`);
  await page.unroute("**/run?id=*");
  await page.setViewportSize({ width: 390, height: 800 });
  await shot("live-phone");
  assert.deepEqual(errors, []);
  await client.close();
  await until("#state", "Disconnected");
  assert.equal(await text("#run span"), id);
  console.log(`Live viewer passed with ${await page.locator(".node").count()} agents`);
} finally {
  await browser.close();
  await client.close();
  rmSync(checkpoints, { recursive: true, force: true });
}
