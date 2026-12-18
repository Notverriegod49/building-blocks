import { chromium } from "playwright-core";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { demo } from "./demo.js";
const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL || "msedge",
});
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e));
  await page.addInitScript(() => {
    window.showOpenFilePicker = async () => [
      { getFile: async () => new File([window.source], "test.json") },
    ];
  });
  await page.goto(pathToFileURL("index.html").href);
  assert.equal(await page.locator(".node").count(), 51);
  assert.equal(await page.locator(".assignment").count(), 40);
  const before = await page.locator(".counts").textContent();
  await page.waitForFunction(
    (text) => document.querySelector(".counts").textContent !== text,
    before,
    { timeout: 9000 },
  );
  await page.locator(".jump").first().click();
  await page.locator(".node").first().waitFor();
  await page.click("#work");
  await page.click("#run");
  await page.click("#sample");
  assert.equal(await page.locator(".node").count(), 10);
  await page.locator(".event").first().click();
  assert.equal(await page.locator("#state").textContent(), "Paused");
  await page.locator(".node").first().click();
  await page.locator("#clear").click();
  await page.click("#plus");
  await page.click("#fit");
  const run = process.argv[2]
    ? JSON.parse(readFileSync(process.argv[2]))
    : { ...demo, swarm_id: "fixture" };
  await page.evaluate((r) => (window.source = JSON.stringify(r)), run);
  await page.click("#open");
  await page.waitForFunction(
    () => document.querySelector("#state").textContent === "Following",
  );
  assert.equal(
    await page.locator(".node").count(),
    1 +
      Object.values(run.teams).reduce(
        (n, t) => n + 1 + t.specialists.length,
        0,
      ),
  );
  await page.click("#stats");
  await page.fill("#find", Object.values(run.teams)[0].specialists[0].title);
  await page.locator("#results button").first().click();
  await page.locator(".chosen").waitFor();
  await page.evaluate(() => {
    const r = JSON.parse(window.source);
    r.swarm_id = "changed";
    window.source = JSON.stringify(r);
  });
  await page.waitForFunction(
    () => document.querySelector("#run span").textContent === "changed",
    null,
    { timeout: 5000 },
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click("#reset");
  await page.click("#panel");
  await page.locator("aside").waitFor();
  assert.deepEqual(errors, []);
  console.log(
    "Viewer passed with",
    await page.locator(".node").count(),
    "agents",
  );
} finally {
  await browser.close();
}
