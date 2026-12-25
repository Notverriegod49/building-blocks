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
