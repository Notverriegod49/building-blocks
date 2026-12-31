import { chromium } from "playwright-core";
import { pathToFileURL, fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { build } from "esbuild";
import { demo } from "./demo.js";
import { processView } from "../dist/viewer/process.js";
const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => JSON.parse(readFileSync(resolve(here, "fixtures", name), "utf8"));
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
  assert.equal(await page.locator(".node").count(), 52); // 51 agents and the task reviews
  assert.equal(await page.locator(".assignment").count(), 41);
  // XL demo Run view is explicitly simulated and records no tier calls.
  await page.click("#obs");
  await page.locator("#runview .banner").waitFor();
  const xlRunText = await page.locator("#runview").textContent();
  assert.match(xlRunText, /Simulated demo/);
  assert.match(xlRunText, /No recorded model calls/);
  await page.click("#work");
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
  assert.equal(await page.locator(".node").count(), 11);
  await page.locator(".event").first().click();
  assert.equal(await page.locator("#state").textContent(), "Paused");
  await page.click("#fit");
  await page.locator(".node").first().click();
  await page.locator("#clear").click();
  await page.click("#plus");
  await page.click("#fit");
  const run = process.argv[2]
    ? (await import("../dist/swarm/checkpoint-journal.js")).readCheckpoint(process.argv[2])
    : { ...demo, swarm_id: "fixture" };
  await page.evaluate((r) => (window.source = JSON.stringify(r)), run);
  await page.click("#open");
  await page.waitForFunction(
    () => document.querySelector("#state").textContent === "Following",
  );
  assert.equal(
    await page.locator(".node").count(),
    1 + processView(run).reviewers.length +
      Object.values(run.teams).reduce(
        (n, t) => n + 1 + t.specialists.length,
        0,
      ),
  );
  await page.click("#stats");
  await page.fill("#find", Object.values(run.teams)[0].specialists[0].title);
  await page.locator("#results button").first().click();
  await page.locator(".chosen").waitFor();
  await page.click("#stats");
  await page.fill("#find", "Task reviews");
  assert.match(await page.locator("#results button").first().textContent(), /Task reviews.*Reviews and checks/);
  await page.locator("#results button").first().click();
  await page.locator(".chosen", { hasText: "Task reviews" }).waitFor();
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

  // Real coordinator checkpoint: tier evidence, budget, gates, delivery.
  const openFixture = async (data) => {
    await page.evaluate((r) => (window.source = JSON.stringify(r)), data);
    await page.click("#open");
    await page.waitForFunction(
      () => document.querySelector("#state").textContent === "Following",
    );
  };
  const real = fixture("checkpoint-run.json");
  await openFixture(real);
  await page.waitForFunction(
    (id) => document.querySelector("#run span").textContent === id,
    real.swarm_id,
  );
  await page.click("#obs");
  await page.locator("#runview .tierrow").first().waitFor();
  const runText = await page.locator("#runview").textContent();
  assert.match(runText, /No recorded model calls/);
  assert.match(runText, /Recorded budget snapshot/);
  assert.match(runText, /Merge blocked/);
  assert.match(runText, /Consumed by recipient/);
  assert.match(
    await page.locator(".tierrow", { hasText: "Specialists" }).textContent(),
    /\d+ calls/,
  );
  assert.ok((await page.locator(".gaterow .badge.done").count()) > 0);
  assert.ok((await page.locator(".problems li").count()) > 0);
  // Timeline filters and delivery evidence badges.
  await page.click('#filters button[data-kind="call"]');
  await page.locator(".event").first().waitFor();
  assert.equal(
    await page.locator(".event .time span").first().textContent(),
    "Model call",
  );
  await page.click('#filters button[data-kind="message"]');
  await page.locator(".badge", { hasText: "consumed by" }).first().waitFor();
  await page.locator(".badge", { hasText: "not consumed" }).first().waitFor();
  await page.click('#filters button[data-kind="gate"]');
  await page.locator(".event").first().waitFor();
  await page.click('#filters button[data-kind="all"]');

  // Autonomous-run checkpoint: real three-tier calls, receipts and gate evidence.
  const autonomy = fixture("checkpoint-autonomy.json");
  const tierCount = (tier) =>
    autonomy.call_logs.filter((c) => c.tier === tier).length;
  await openFixture(autonomy);
  await page.waitForFunction(
    (id) => document.querySelector("#run span").textContent === id,
    autonomy.swarm_id,
  );
  await page.click("#obs");
  await page.locator("#runview .tierrow").first().waitFor();
  for (const [label, tier] of [
    ["Orchestrator", "orchestrator"],
    ["Team leads", "team_lead"],
    ["Specialists", "specialist"],
  ]) {
    const rowText = await page
      .locator(".tierrow", { hasText: label })
      .textContent();
    assert.ok(
      rowText.includes(`${tierCount(tier)} call`),
      `${label} row must render ${tierCount(tier)} recorded calls, got: ${rowText}`,
    );
    assert.ok(!rowText.includes("No recorded model calls"));
  }
  const autonomyRunText = await page.locator("#runview").textContent();
  assert.ok(!autonomyRunText.includes("No recorded model calls"));
  assert.match(autonomyRunText, /Recorded budget snapshot/);
  assert.match(autonomyRunText, /Delivery refused before merge/);
  assert.match(autonomyRunText, /gate gate_shape_lock failed/);
  assert.equal(
    await page.locator(".gaterow .badge.done").count(),
    autonomy.final.gate_results.length,
  );
  const consumedCount = await page.evaluate(() => {
    const span = [...document.querySelectorAll("#runview .kvgrid span")].find(
      (s) => s.textContent === "Consumed by recipient",
    );
    return span?.nextElementSibling?.textContent;
  });
  assert.equal(
    consumedCount,
    String(autonomy.blackboard.messages.filter((m) => m.consumed_by).length),
  );
  assert.match(
    await page.locator("#stats").textContent(),
    new RegExp(`${autonomy.call_logs.length} recorded calls`),
  );
  // Timeline: tier receipts on call rows, review verdicts, refused gate round.
  await page.click('#filters button[data-kind="call"]');
  await page.locator(".event").first().waitFor();
  assert.equal(
    await page.locator(".event .time span").first().textContent(),
    "Model call",
  );
  await page.locator(".badge", { hasText: "orchestrator" }).first().waitFor();
  await page.locator(".badge", { hasText: "team lead" }).first().waitFor();
  await page.click('#filters button[data-kind="review"]');
  await page.locator(".badge", { hasText: "revise" }).first().waitFor();
  await page.locator(".badge", { hasText: "accept" }).first().waitFor();
  await page.click('#filters button[data-kind="gate"]');
  await page
    .locator(".event .time span", { hasText: "Delivery refused" })
    .first()
    .waitFor();
  await page
    .locator(".badge", { hasText: "failed gates: gate_shape_lock" })
    .first()
    .waitFor();
  await page
    .locator(".event .time span", { hasText: "Integration decision" })
    .first()
    .waitFor();
  await page.click('#filters button[data-kind="message"]');
  await page
    .locator(".badge", { hasText: `consumed by ${autonomy.orchestrator.agent_id}` })
    .first()
    .waitFor();
  await page.click('#filters button[data-kind="all"]');
  // Graph node receipts: orchestrator and lead show their recorded call counts.
  await page.click("#map");
  await page.locator(".node").first().click();
  assert.match(
    await page.locator("#detail").textContent(),
    new RegExp(`${tierCount("orchestrator")} recorded model calls`),
  );
  const firstLead = Object.values(autonomy.teams)[0].lead;
  const leadCalls = autonomy.call_logs.filter(
    (c) => c.agent_id === firstLead.agent_id,
  ).length;
  await page.locator(".node").nth(1).click();
  assert.match(
    await page.locator("#detail").textContent(),
    new RegExp(`${leadCalls} recorded model calls`),
  );

  // Executing checkpoint: running state and in-flight call from real evidence.
  await openFixture(fixture("checkpoint-executing.json"));
  await page.click("#map");
  await page.locator("#cards .status.active", { hasText: "Executing" }).first().waitFor();
  await page.click('#filters button[data-kind="call"]');
  await page.locator(".badge", { hasText: "in flight" }).first().waitFor();
  await page.click('#filters button[data-kind="all"]');

  // Legacy snapshot: honest degradation, no invented telemetry.
  await openFixture(fixture("checkpoint-legacy.json"));
  await page.click("#obs");
  assert.match(await page.locator("#runview").textContent(), /No usage recorded/);
  await page.click('#filters button[data-kind="message"]');
  await page.locator(".badge", { hasText: "delivery not recorded" }).first().waitFor();
  await page.click('#filters button[data-kind="all"]');

  // Legacy delivered snapshot: integrity flags surface the old failures.
  await openFixture(fixture("checkpoint-legacy-integrity.json"));
  await page.click("#obs");
  await page.locator(".flagrow").first().waitFor();
  assert.match(
    await page.locator("#runview").textContent(),
    /delivered even though/,
  );

  // Hostile checkpoint: text renders escaped, nothing executes.
  await openFixture(fixture("checkpoint-xss.json"));
  await page.click("#map");
  await page.locator(".node").first().click();
  await page.locator(".event").first().click();
  await page.click("#obs");
  await page.locator("#runview .runcard").first().waitFor();
  assert.ok(
    (await page.locator("#runview").textContent()).includes("<script>"),
    "hostile text should be visible as literal text",
  );
  assert.equal(await page.evaluate(() => window.__xss), undefined);
  assert.equal(await page.locator("img").count(), 0);
  // The bundle script removes itself via body.innerHTML; any injected
  // <script> element would raise this count above zero.
  assert.equal(await page.locator("script").count(), 0);

  // Resetting the layout brings back a card that was dragged away.
  await openFixture(demo);
  await page.click("#map");
  const card = page.locator(".node").nth(3);
  const place = () => card.evaluate((el) => [el.style.left, el.style.top]);
  await card.click();
  const marked = () => card.evaluate((el) => el.classList.contains("chosen"));
  assert.equal(await marked(), true);
  const home = await place(), spot = await card.boundingBox();
  await page.mouse.move(spot.x + 40, spot.y + 20);
  await page.mouse.down();
  await page.mouse.move(spot.x + 90, spot.y + 70, { steps: 4 });
  await page.mouse.up();
  assert.notDeepEqual(await place(), home);
  assert.equal(await marked(), true, "a dragged card stays chosen");
  await page.click("#reset");
  assert.deepEqual(await place(), home);

  // Text with Windows line endings can still be picked in the activity list.
  const windows = structuredClone(demo);
  windows.blackboard.messages = [{ from: "orchestrator", to: "team:art", body: "first\r\nsecond\rthird", timestamp: "2026-01-01T00:00:00Z" }];
  await openFixture(windows);
  await page.locator(".event", { hasText: "second" }).first().click();
  await page.locator(".event.hot", { hasText: "second" }).first().waitFor();

  // Updating in place gives the same page as drawing it from nothing.
  const morphing = await build({ entryPoints: [resolve(here, "morph.js")], bundle: true, write: false, format: "iife", globalName: "Morph" });
  await page.evaluate(morphing.outputFiles[0].text + ";window.Morph = Morph");
  const wrong = await page.evaluate(() => {
    let seed = 11;
    const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
    const item = (id, depth = 0) => {
      const tag = ["div", "p", "span"][random(3)], inner = depth > 2 ? "" : Array.from({ length: random(4) }, (_, i) => (random(3) ? item(random(2) ? `${id}-${i}` : "", depth + 1) : "text" + random(5))).join("");
      return `<${tag}${id ? ` data-key="${id}"` : ""}${random(2) ? ` class="c${random(3)}"` : ""}${random(2) ? ` title="t${random(3)}"` : ""}>${inner}</${tag}>`;
    };
    // Nodes are compared, not text, because the order of attributes doesn't matter.
    const same = (el, html) => {
      const fresh = document.createElement("div");
      fresh.append(Object.assign(document.createElement("template"), { innerHTML: html }).content);
      return fresh.isEqualNode(el);
    };
    const root = document.createElement("div"), list = document.createElement("div");
    for (let round = 0; round < 500; round++) {
      const ids = Array.from({ length: 8 }, (_, i) => "k" + i).filter(() => random(3)).sort(() => random(3) - 1);
      const html = ids.map((id) => item(id)).join("");
      window.Morph.morph(root, html);
      if (!same(root, html)) return { round, html, got: root.innerHTML };
      const rows = ids.map((id) => [id, `<div class="c${random(3)}">${random(4)}</div>`]);
      const before = new Map([...list.children].map((el) => [el.dataset.id, el]));
      window.Morph.morphList(list, rows.map(([id, row]) => [id, row.replace("<div", `<div data-id="${id}"`)]));
      if (list.innerHTML !== rows.map(([id, row]) => row.replace("<div", `<div data-id="${id}"`)).join("")) return { round, rows, got: list.innerHTML };
      for (const el of list.children) if (before.has(el.dataset.id) && before.get(el.dataset.id) !== el) return { round, replaced: el.dataset.id };
    }
  });
  assert.equal(wrong, undefined, JSON.stringify(wrong));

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
