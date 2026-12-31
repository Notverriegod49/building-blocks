// Checks the live page in a real browser against the built server with a mock
// provider. Run `npm run build` in the repository root first.
// Pass a folder to save screenshots.
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "playwright-core";

const shots = process.argv[2];
// A client without chat panels, so the page opens at once.
process.env.NO_PANEL = "1";
const { client, finish, opened, start } = await import("./mock-swarm.js");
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

  const first = await start("Build a CSV import tool", { change_review: "full" });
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
  const second = await start("Write release notes", { execution: { workspace: ".", allow: { "*": ["fs_read", "fs_write", "run_command"] } } });
  await page.waitForFunction((old) => document.querySelector("#run span").textContent !== old, id);
  // Each step shows while it happens, and the list and the timeline keep it.
  await page.locator("#board .step.tool", { hasText: "Running check" }).first().waitFor();
  await page.locator("#process em", { hasText: "Running check" }).first().waitFor();
  await page.click('#filters [data-kind="tool"]');
  await page.locator(".event", { hasText: "Edited" }).first().waitFor();
  await page.click('#filters [data-kind="all"]');
  await page.click("#time");
  await page.waitForFunction(() => /^[1-9]\d* in a model call now$/.test(document.querySelector("#atonce").textContent));
  const picture = () => page.evaluate(() => document.querySelector("#lanes canvas").toDataURL());
  const before = await picture();
  await wait(300);
  assert.notEqual(await picture(), before, "bars grow while agents work");
  await page.locator("#lanes canvas").click({ position: { x: 60, y: 96 + 24 * 2 + 12 } });
  await page.locator("#detail .steps li").first().waitFor();
  await shot("live-timeline");
  const height = () => page.evaluate(() => document.querySelector("#lanes .spacer").offsetHeight);
  const everyone = await height();
  await page.click("#onlyopen");
  assert.ok((await height()) < everyone, "idle agents are hidden");
  await page.click("#onlyopen");
  await page.click("#clear");
  // A message travels along its line in the graph.
  await page.click("#map");
  await page.locator("#flights circle").first().waitFor({ state: "attached" });
  // Dragging still works while updates arrive.
  const card = page.locator(".node").first(), box = await card.boundingBox();
  await page.mouse.move(box.x + 20, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(box.x - 60, box.y + 60, { steps: 4 });
  await page.mouse.up();
  const moved = await card.evaluate((el) => el.style.left);
  // An element that stays is the same one after an update.
  await page.evaluate(() => { document.querySelector(".node").marked = true; });
  const seen = await text('#filters [data-kind="all"]');
  await page.waitForFunction((old) => document.querySelector('#filters [data-kind="all"]').textContent !== old, seen);
  assert.equal(await page.evaluate(() => document.querySelector(".node").marked), true);
  assert.equal(await card.evaluate((el) => el.style.left), moved);
  await page.click("#work");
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
  // The combined review has its own stage, worker line and nodes.
  await page.waitForFunction(() => [...document.querySelectorAll(".now b")].some((el) => / review$/.test(el.textContent)), null, { timeout: 60000 });
  await shot("live-review");
  await until("#process", "to fix", 60000);
  await page.click("#map");
  await page.locator(".node", { has: page.getByText("Security review", { exact: true }) }).click();
  await page.locator("#detail", { hasText: "Input reaches the parser unchecked" }).waitFor();
  await shot("live-review-finding");
  await page.click("#clear");
  await page.click("#work");
  await until("#run small", "DELIVER", 60000);
  assert.equal(await page.locator(".stages .is-done").count(), 6);
  assert.equal(await page.locator(".now").count(), 0);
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
  await finish();
}
