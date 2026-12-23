/**
 * Opt-in live test: two teams of real agents change one small codebase together.
 * It spends money, up to a hard cap in dollars.
 *
 *   npx --no-install tsx scripts/live-swarm.ts google --input 3 --output 15 --cap 3 --out result.json
 *
 * Add --scenario same-file for a smaller run: two agents fix different functions
 * in one file at the same time, each in a private copy that merges on acceptance.
 * The result also becomes a branch in a throwaway repository, with a PR description.
 *
 * --input and --output are the model's prices per million tokens. The store team
 * picks new names that the client team needs, so somebody has to speak up.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { capped, configuredProviders } from "./provider-smoke.js";
import { createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { runAutonomousSwarm } from "../src/swarm/autonomy.js";
import { runCommand } from "../src/tools/command.js";
import { SwarmAdapterError, type ModelEntry, type ProviderAdapter, type RoleProfile } from "../src/types.js";

const FILES = {
  "store.mjs": `const items = { a: { id: "a", price: 10 }, b: { id: "b", price: 2.5 }, c: { id: "c", price: 0.1 }, d: { id: "d", price: 0.2 } };
export function getItem(id) { return items[id] ?? null; }
export function listItems() { return Object.values(items); }
`,
  "report.mjs": `import { getItem } from "./store.mjs";
export async function total(ids) {
  let sum = 0;
  for (const id of ids) sum += getItem(id)?.price ?? 0;
  return "$" + sum;
}
`,
  "audit.mjs": `import { listItems } from "./store.mjs";
export async function mostExpensive() {
  return listItems().reduce((a, b) => (b.price > a.price ? b : a)).id;
}
export async function averagePrice() {
  const items = listItems();
  return "$" + (items.reduce((n, i) => n + i.price, 0) / items.length).toFixed(2);
}
`,
  "test.mjs": `import assert from "node:assert/strict";
import { getItem, listItems } from "./store.mjs";
import { total } from "./report.mjs";
import { averagePrice, mostExpensive } from "./audit.mjs";
for (const item of await listItems()) for (const v of Object.values(item)) if (typeof v === "number") assert(Number.isInteger(v), "store must hold whole cents");
await assert.rejects(async () => getItem("missing"), "getItem must throw for an unknown item");
assert.equal(await total(["a", "b"]), "$12.50");
assert.equal(await total(["c", "d"]), "$0.30");
await assert.rejects(async () => total(["a", "missing"]), /missing/);
assert.equal(await mostExpensive(), "a");
assert.equal(await averagePrice(), "$3.20");
console.log("ok");
`,
};
const REQUEST = `Change the inventory code in this workspace.
store.mjs (store team): hold prices as whole cents, and throw an error naming the ID for an unknown item instead of returning null. Rename the price field so nobody mistakes cents for dollars. The store team picks the names.
report.mjs and audit.mjs (client team): work with the new store and format results in dollars. total() must reject unknown items.
Both teams work at the same time. Only edit files your team owns. Don't edit test.mjs. Run the "test" command to check the result.`;

const floor = { min_teams: 2, min_specialists: 3 };
const team = (team_id: string, files: string[], count: number, produces: string[], consumes: string[]): RoleProfile["team_templates"][number] => ({
  team_id, name: team_id, lead_title: `${team_id} lead`, lead_persona: "You give each specialist one file and precise acceptance criteria.",
  mandate: `Own and change only ${files.join(" and ")}.`, owns: files, produces, consumes, optional: false, scale_rule: "fixed",
  specialists: [{ role_id: `${team_id}_coder`, title: "JavaScript developer", persona: "You make small, correct changes.", skills: ["JavaScript"],
    typical_tasks: ["Edit a module"], outputs: produces, default_count: count }],
});
const PROFILE: RoleProfile = {
  profile_id: "live_swarm", domain: "Code", description: "Live swarm test", keywords: ["inventory"],
  orchestrator_title: "Engineering lead", orchestrator_persona: "You run two small teams that work at the same time.",
  team_templates: [team("store", ["store.mjs"], 1, ["store_api"], []), team("client", ["report.mjs", "audit.mjs"], 2, ["reports"], ["store_api"])],
  cross_cutting_teams: [], integration_order: ["store", "client"], acceptance_gates: [],
  min_staffing: { S: floor, M: floor, L: floor, XL: floor },
};

interface Scenario { files: Record<string, string>; request: string; profile: RoleProfile; roles: string[]; isolation?: "task"; pull_request?: { branch: string } }
const TEXT_FILES = {
  "text.mjs": `/** Lowercase words joined by single hyphens, with none at either end. */
export function slugify(text) {
  return text.toLowerCase().replace(" ", "-");
}

/** Minutes to read a text at 200 words a minute, rounded up. Empty text takes 0. */
export function readingMinutes(text) {
  return Math.round(text.split(" ").length / 200);
}
`,
  "test.mjs": `import { slugify, readingMinutes } from "./text.mjs";
const checks = {
  slugify: [[slugify("  Hello,  Big World! "), "hello-big-world"], [slugify("a--b"), "a-b"], [slugify("!!"), ""]],
  readingMinutes: [[readingMinutes(""), 0], [readingMinutes(" \\n "), 0], [readingMinutes("one two"), 1], [readingMinutes("a ".repeat(201)), 2], [readingMinutes("a\\n b ".repeat(200)), 2], [readingMinutes(" a ".repeat(200)), 1]],
};
for (const [name, pairs] of Object.entries(checks)) {
  const bad = pairs.filter(([got, want]) => got !== want);
  console.log(name + (bad.length ? " FAILED: " + JSON.stringify(bad.map(([got, want]) => ({ got, want }))) : " ok"));
  if (bad.length) process.exitCode = 1;
}
`,
};
const TEXT_TEAM = team("text", ["text.mjs"], 2, ["text_helpers"], []);
const FLOOR = { min_teams: 1, min_specialists: 2 };
export const SCENARIOS: Record<string, Scenario> = {
  teams: { files: FILES, request: REQUEST, profile: PROFILE, roles: ["store_coder", "client_coder"] },
  "same-file": {
    files: TEXT_FILES, roles: ["text_coder"], isolation: "task", pull_request: { branch: "swarm/live" },
    request: `Fix both functions in text.mjs so they match their comments. Give each function to a different developer. They work at the same time, each in a private copy, and the runtime merges accepted work.
Each developer changes only their own function and leaves the rest of the file exactly as it is. Don't edit test.mjs. The "test" command reports each function separately, so in a private copy the other function still fails. That is expected.`,
    profile: { ...PROFILE, profile_id: "live_same_file", keywords: ["text"], team_templates: [TEXT_TEAM], integration_order: ["text"],
      orchestrator_persona: "You run one small team.", min_staffing: { S: FLOOR, M: FLOOR, L: FLOOR, XL: FLOOR } },
  },
};

/** Refuse a request that could take spending past the cap, counting requests in flight at their worst case. */
export function dollarCap(adapter: ProviderAdapter, price: { input: number; output: number }, cap: number) {
  const usage = { spent: 0, held: 0, calls: 0, input: 0, output: 0, replies: [] as string[] };
  const cost = (input: number, output: number) => (input * price.input + output * price.output) / 1e6;
  const wrapped: ProviderAdapter = {
    id: adapter.id, policy: adapter.policy, capabilities: adapter.capabilities.bind(adapter),
    validate: adapter.validate.bind(adapter), mapError: adapter.mapError.bind(adapter),
    async complete(req, model, ctx) {
      // A token covers at least one byte. The extra covers what the provider adds.
      const worst = cost(Buffer.byteLength(JSON.stringify(req)) + 2000, req.params?.max_tokens ?? model.params?.max_tokens ?? 8192);
      if (usage.spent + usage.held + worst > cap) {
        throw new SwarmAdapterError({ code: "budget_exceeded", message: `The next call could pass the $${cap} cap.`, retryable: false });
      }
      usage.held += worst;
      let actual = worst; // A failed call may still be billed.
      try {
        const res = await adapter.complete(req, model, ctx);
        if (!res.usage.estimated) actual = cost(res.usage.input_tokens, res.usage.output_tokens);
        usage.input += res.usage.input_tokens;
        usage.output += res.usage.output_tokens;
        usage.replies.push(`${ctx.tier}: ${res.text.slice(0, 4000)}`);
        return res;
      } catch (e) {
        // A refused request generates nothing.
        if ([400, 401, 403, 404, 429].includes((e as SwarmAdapterError).provider_status ?? 0)) actual = 0;
        throw e;
      } finally {
        usage.calls++;
        usage.held -= worst;
        usage.spent += actual;
      }
    },
  };
  return { wrapped, usage };
}

export async function liveSwarm(entry: ModelEntry, price: { input: number; output: number }, cap: number, adapter?: ProviderAdapter, scenario = SCENARIOS.teams) {
  const { files, profile } = scenario;
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), "live-swarm-")));
  const app = path.join(root, "app");
  fs.mkdirSync(app);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(app, name), text);
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: app, encoding: "utf8", stdio: "pipe",
      // Ignore the caller's Git settings, so nothing outside this folder can be touched.
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" } }).trim();
    if (scenario.pull_request) {
      git("init", "-q", "--template=");
      git("config", "user.name", "Live swarm");
      git("config", "user.email", "swarm@example.invalid");
      git("add", ".");
      git("commit", "-qm", "Add text helpers");
    }
    const { registry } = createDefaultAdapterRegistry();
    const { wrapped, usage } = dollarCap(adapter ?? registry.get(entry.provider)!, price, cap);
    registry.register(wrapped);
    const { coordinator } = createBuildingBlocksServer({ adapters: registry,
      execution: { root, commands: { test: { argv: [process.execPath, "test.mjs"], timeout_ms: 20_000 } } } });
    coordinator.profiles.register(structuredClone(profile));
    const tools = ["fs_list", "fs_read", "fs_search", "fs_write", "run_command"];
    const started = Date.now();
    const run = await runAutonomousSwarm(coordinator, {
      request: scenario.request, profile_hint: profile.profile_id, complexity: "M", max_model_calls: 120, max_integration_rounds: 3, max_rework_rounds: 1,
      init: {
        models: { live: capped(entry, 0).entry }, model_bindings: { tiers: { orchestrator: "live", team_lead: "live", specialist: "live" } },
        budgets: { token_budget_total: 2_000_000 },
        execution: { workspace: "app", allow: Object.fromEntries(scenario.roles.map(role => [role, tools])), isolation: scenario.isolation, pull_request: scenario.pull_request,
          required_gates: [{ gate_id: "tests_pass", owner: "orchestrator", criteria: ["The test command passes"], check: { type: "command", command: "test" } }] },
      },
    });
    const sw = coordinator.getSwarm(run.swarm_id);
    const testUnchanged = fs.readFileSync(path.join(app, "test.mjs"), "utf8") === files["test.mjs"];
    fs.writeFileSync(path.join(app, "test.mjs"), files["test.mjs"]);
    // Agents wrote this code, so run it without this process's environment and keys.
    const check = await runCommand({ argv: [process.execPath, "test.mjs"], timeout_ms: 20_000 }, app);
    const independent = check.ok ? "passed" : `${check.error ?? ""} ${check.output}`.slice(0, 600);
    const tasks = Object.values(sw.tasks);
    return {
      status: run.status, failure_reason: run.failure_reason, seconds: Math.round((Date.now() - started) / 1000),
      dollars: Number(usage.spent.toFixed(3)), calls: usage.calls, input_tokens: usage.input, output_tokens: usage.output,
      independent_test: independent, pull_request: run.final?.pull_request,
      branch_log: run.pull_request?.commit && git("log", "--stat", "--format=%s%n%b", "HEAD.." + run.pull_request.commit), test_file_unchanged: testUnchanged, contracts: Object.values(sw.blackboard.contracts),
      messages: (sw.updates ?? []).map(u => ({ kind: u.kind, from: u.from, to: u.to, body: u.body, at: u.at - started,
        read_by: tasks.filter(t => t.update_receipts?.includes(u.id)).map(t => t.agent_id) })),
      dropped: sw.events.filter(e => e.type === "update_dropped").map(e => e.payload),
      tasks: tasks.map(t => ({ agent: t.agent_id, status: t.status, objective: t.spec.objective, depends_on: t.spec.depends_on,
        attempts: t.execution_attempts, reviews: t.reviews, changes: t.workspace_changes, start: Date.parse(t.started_at ?? "") - started, end: Date.parse(t.completed_at ?? "") - started })),
      tools: (sw.tool_log ?? []).map(l => ({ agent: l.agent_id, tool: l.tool, ok: l.ok, path: l.detail?.path })),
      errors: sw.call_logs.filter(l => l.error).map(l => l.error), issues: run.top_issues,
      replies: usage.replies,
      files: Object.fromEntries(Object.keys(files).map(name => [name, fs.readFileSync(path.join(app, name), "utf8")])),
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    input: { type: "string" }, output: { type: "string" }, cap: { type: "string" }, out: { type: "string" }, scenario: { type: "string", default: "teams" } } });
  const configured = configuredProviders(process.env);
  const [input, output, cap] = [values.input, values.output, values.cap].map(Number);
  if (!Object.hasOwn(configured, positionals[0]) || ![input, output, cap].every(n => Number.isFinite(n) && n > 0)) {
    throw new Error("Name one configured provider and give --input, --output and --cap in dollars.");
  }
  if (!Object.hasOwn(SCENARIOS, values.scenario)) throw new Error("Scenarios: " + Object.keys(SCENARIOS).join(", "));
  const result = JSON.stringify(await liveSwarm(configured[positionals[0]], { input, output }, cap, undefined, SCENARIOS[values.scenario]), null, 2);
  if (values.out) fs.writeFileSync(values.out, result);
  console.log(result.replace(/"replies": \[[\s\S]*?\n  \],\n/, ""));
}
