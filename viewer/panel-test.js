// Checks the chat panel in a real browser, inside a small stand-in for a chat
// client. Run `npm run build` in the repository root first.
// Pass a folder to save screenshots.
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "playwright-core";
import { client, finish, opened, start } from "./mock-swarm.js";

const shots = process.argv[2];
const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL || "msedge",
});
// The same limits that T3 Code puts on a panel without declared domains.
const CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'";
const host = `<!doctype html><body style="margin:16px;background:light-dark(#fff,#101216)"><script>
addEventListener("message", async ({ source, data }) => {
  const frame = document.querySelector("iframe");
  if (source !== frame?.contentWindow) return;
  const reply = (result) => source.postMessage({ jsonrpc: "2.0", id: data.id, result }, "*");
  const tell = (method, params) => source.postMessage({ jsonrpc: "2.0", method, params }, "*");
  (window.log ??= []).push(data.method);
  if (data.method === "ui/initialize") {
    await new Promise((r) => setTimeout(r, 150));
    reply({ protocolVersion: "2026-01-26", hostInfo: { name: "test", version: "1" },
      hostCapabilities: { serverResources: {}, openLinks: {} },
      hostContext: { theme: window.theme, displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"] } });
  } else if (data.method === "ui/notifications/initialized") {
    tell("ui/notifications/tool-input", { arguments: {} });
    tell("ui/notifications/tool-result", window.toolResult);
  } else if (data.method === "ui/notifications/size-changed") frame.style.height = data.params.height + "px";
  else if (data.method === "ui/request-display-mode") {
    frame.style.height = data.params.mode === "fullscreen" ? "860px" : "";
    reply({ mode: data.params.mode });
  } else if (data.method === "ui/open-link") { window.link = data.params.url; reply({}); }
  else if (data.method === "resources/read") {
    window.reads = (window.reads || 0) + 1;
    window.inFlight = (window.inFlight || 0) + 1;
    window.most = Math.max(window.most || 0, window.inFlight);
    const result = window.fake ?? await window.readResource(data.params.uri);
    await new Promise((r) => setTimeout(r, window.delay || 0));
    window.inFlight--;
    if (result.error) source.postMessage({ jsonrpc: "2.0", id: data.id, error: { code: -32000, message: result.error } }, "*");
    else reply(result);
  }
});
window.show = (html, toolResult, theme) => {
  Object.assign(window, { toolResult, theme });
  document.documentElement.style.colorScheme = theme;
  document.querySelector("iframe")?.remove();
  const frame = document.createElement("iframe");
  frame.sandbox = "allow-scripts";
  frame.style = "width:100%;height:80px;border:1px solid #8884;border-radius:8px";
  frame.srcdoc = html;
  document.body.append(frame);
};</script>`;
try {
  const page = await browser.newPage({ viewport: { width: 760, height: 900 } });
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.exposeFunction("readResource", (uri) =>
    client.readResource({ uri }).catch((e) => ({ error: e.message })),
  );
  // Answered here, so nothing leaves this computer.
  await page.route("http://chat.test/", (route) => route.fulfill({ contentType: "text/html", body: host }));
  await page.goto("http://chat.test/");

  const { tools } = await client.listTools();
  const uri = tools.find((t) => t.name === "swarm_run_autonomous")._meta.ui.resourceUri;
  const [resource] = (await client.readResource({ uri })).contents;
  assert.equal(resource.mimeType, "text/html;profile=mcp-app");
  const html = resource.text.replace(
    "<!doctype html>",
    `<!doctype html><meta http-equiv="Content-Security-Policy" content="${CSP}">`,
  );
  const show = (data, theme = "dark") =>
    page.evaluate(([h, r, t]) => window.show(h, r, t), [
      html,
      { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] },
      theme,
    ]);
  const panel = page.frameLocator("iframe");
  const shot = (name) => shots && page.screenshot({ path: `${shots}/${name}.png` });

  const job = await start("Build a CSV import tool with <b>tests</b>", { change_review: "team", execution: { workspace: ".", allow: { "*": ["fs_read", "fs_write", "run_command"] } } });
  await show(job);
  await panel.locator("#title", { hasText: "CSV import" }).waitFor();
  assert.equal(await panel.locator("#title b").count(), 0);
  await panel.locator("article .agent.active").first().waitFor();
  assert.ok((await panel.locator(".agent").count()) > 10);
  await panel.locator("#feed li").first().waitFor();
  await panel.locator("article .agent em", { hasText: "Running check" }).first().waitFor();
  await panel.locator(".now em").first().waitFor();
  await shot("panel-dark");
  const first = panel.locator("article .agents .agent").first();
  await first.click();
  assert.match(await panel.locator("#detail").textContent(), /mock-fast/);
  await wait(2000);
  assert.equal(await first.getAttribute("aria-pressed"), "true");
  // The panel grows with its content and never scrolls sideways.
  const frame = page.frames().at(-1);
  assert.ok(await frame.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await panel.locator("#expand", { hasText: "Expand" }).click();
  await panel.locator("#expand", { hasText: "Collapse" }).waitFor();
  await shot("panel-full");
  await panel.locator("#expand").click();
  await panel.locator("#full").click();
  await page.waitForFunction(() => window.link?.startsWith("http://127.0.0.1:"));
  // The chat already shows the swarm, so no browser page opens.
  await wait(3000);
  assert.deepEqual(opened, []);
  await panel.locator(".now b", { hasText: "Team consistency review" }).first().waitFor({ timeout: 90000 });
  await panel.locator("article .agent", { hasText: "Team consistency review" }).waitFor();
  await shot("panel-review");
  await panel.locator(".phase", { hasText: "Delivered" }).waitFor({ timeout: 60000 });
  const reads = await page.evaluate(() => window.reads);
  await wait(2500);
  assert.equal(await page.evaluate(() => window.reads), reads, "a finished swarm needs no more reads");
  await page.setViewportSize({ width: 390, height: 900 });
  await show(job, "light");
  await panel.locator(".phase", { hasText: "Delivered" }).waitFor();
  assert.ok(await page.frames().at(-1).evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shot("panel-light-phone");
  await show({ swarm_id: "sw_gone" });
  await panel.locator("#note", { hasText: "no longer in this session" }).waitFor();

  // Switching tabs during a slow read starts no second one.
  const reading = { id: "review:security", title: "Security review", pass: "security", state: "active", done: 0, total: 1, working: 1, blocking: 0, minor: 0 };
  const process0 = { stages: [{ id: "change", label: "Combined review", state: "active", done: 0, total: 1 }, { id: "deliver", label: "Delivery", state: "waiting", done: 0, total: 1 }],
    reviewers: [reading], parts: [], findings: [], nodes: {}, working: [{ id: reading.id, title: reading.title, doing: "Reading a.ts" }], working_total: 1 };
  const start0 = { process: process0, phase: "EXECUTE", request: "Fake", swarm_id: "sw_fake", teams: {}, tasks: {}, blackboard: {}, events: [], config: {} };
  const fake = (value) => page.evaluate((v) => { window.fake = v && { contents: [{ text: JSON.stringify(v) }] }; }, value);
  await fake({ version: 5, run: start0 });
  await page.evaluate(() => Object.assign(window, { delay: 500, most: 0, reads: 0, log: [] }));
  await show({ swarm_id: "sw_fake" });
  await page.waitForFunction(() => window.reads === 1);
  const inner = page.frames().at(-1);
  await inner.evaluate(() => { for (let i = 0; i < 3; i++) document.dispatchEvent(new Event("visibilitychange")); });
  await panel.locator(".phase", { hasText: "Working" }).waitFor();
  await page.waitForFunction(() => window.reads >= 3);
  await panel.locator('[data-agent="review:security"][title$="Working"]').waitFor();
  assert.equal(await page.evaluate(() => window.most), 1);
  const log = await page.evaluate(() => window.log);
  assert.ok(log.indexOf("ui/notifications/size-changed") > log.indexOf("ui/notifications/initialized"));
  // A cancelled run stops the panel even though its swarm never ended.
  await fake({ version: 5, job: "cancelled" });
  await panel.locator("#note", { hasText: "cancelled" }).waitFor();
  await panel.locator(".phase", { hasText: "Stopped" }).waitFor();
  await panel.locator('[data-agent="review:security"][title$="Waiting"]').waitFor();
  assert.equal(await panel.locator(".is-active, .now").count(), 0);
  await panel.locator(".is-bad", { hasText: "Stopped" }).waitFor();
  // Nothing happens after teardown, even when an answer is still on its way.
  await fake({ version: 6, run: start0 });
  await page.evaluate(() => { window.reads = 0; });
  await show({ swarm_id: "sw_fake" });
  await page.waitForFunction(() => window.reads === 1);
  await page.evaluate(() => document.querySelector("iframe").contentWindow.postMessage({ jsonrpc: "2.0", id: "bye", method: "ui/resource-teardown", params: {} }, "*"));
  await wait(2500);
  assert.equal(await page.evaluate(() => window.reads), 1);
  assert.equal(await panel.locator(".phase").count(), 0);
  assert.deepEqual(errors, []);
  console.log("Chat panel passed");
} finally {
  await browser.close();
  await finish();
}
