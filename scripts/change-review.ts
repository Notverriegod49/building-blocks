/**
 * Measure how many planted defects combined review finds.
 *
 *   npx --no-install tsx scripts/change-review.ts                        scripted, checks the harness only
 *   npx --no-install tsx scripts/change-review.ts --live google          a small paid run
 *   npx --no-install tsx scripts/change-review.ts --live google shop     three teams and 17 defects
 */
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { capped, configuredProviders, PROFILE } from "./provider-smoke.js";
import { createDefaultAdapterRegistry, MockAdapter } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { runAutonomousSwarm } from "../src/swarm/autonomy.js";
import { MAX_FINDINGS } from "../src/swarm/change-review.js";
import type { ModelEntry, ProviderAdapter } from "../src/types.js";

interface Plant { name: string; file: string; line: number; claim: RegExp }
interface Fixture { teams: Record<string, string[]>; sources: Record<string, string[]>; plants: Plant[]; max_reviews: number }

const smallSources: Fixture["sources"] = {
  "api.ts": [
    "export const normalize = (s: string) => s.trim().toLowerCase();",
    "export function create(name: string) {",
    "  if (!name) throw new Error('missing');",
    "  return { itemId: normalize(name) };",
    "}",
  ],
  "client.ts": [
    "import {create} from './api';",
    "const normalize = (s: string) => s.trim().toLowerCase();",
    "export function lookup(name: string) {",
    "  if (!name) return null;",
    "  return create(normalize(name)).id;",
    "}",
    "// Quantity must be a positive safe integer. No tests exist for this new function.",
    "export const quantity = (input: string) => Number(input);",
  ],
  "clean.ts": ["export const double = (x: number) => x * 2;"],
};
const smallPlants: Array<[string, string, number, RegExp]> = [
  ["inconsistent missing-name error", "client.ts", 4, /inconsisten|differ|throw.*\bnull\b|\bnull\b.*throw/i],
  ["duplicated helper", "client.ts", 2, /duplicat|already (export|defin)|re-?implement/i],
  ["stale field", "client.ts", 5, /stale|itemId/],
  ["missing validation", "client.ts", 8, /validat|NaN|integer/i],
  ["missing test", "client.ts", 7, /\b(un)?test(s|ed)?\b/i],
];
const small: Fixture = { teams: { copy: ["api.ts", "clean.ts"], client: ["client.ts"] }, sources: smallSources, max_reviews: 14,
  plants: smallPlants.map(([name, file, line, claim]) => ({ name, file, line, claim })) };

// Wording that shows a finding is about the planted defect and not something else on that line.
const SHOP_CLAIMS: Record<string, RegExp> = {
  "sql-injection": /inject|concatenat|parameteri[sz]|interpolat/i,
  "page-offset": /page|offset|off.by.one|first|skip/i,
  "stock-race": /race|concurren|atomic|oversell|negative|below zero|simultaneous/i,
  "discount-range": /range|negative|valid|bound|100|NaN/i,
  "free-shipping-boundary": /5000|50\.00|boundary|exactly|>=|or more/i,
  "empty-assertion": /assert|undefined|900|800|value|verif/i,
  "stale-price-field": /unitCents|price|NaN|exist/i,
  "missing-await": /await|promise|unhandled/i,
  "missing-owner-check": /own|userId|authori[sz]|other (customer|user)|another|IDOR|access/i,
  "unawaited-assertion": /await|promise/i,
  "token-in-log": /log|token|sensitive/i,
  "double-charge": /idempoten|twice|double|duplicate|more than once/i,
  "timing-attack": /timing|constant.time/i,
  "dollars-as-cents": /cents|dollar|\/ ?100|unit/i,
  "swallowed-error": /swallow|null|hide|mask|ok\b|status|inconsisten|ShopError/i,
  "duplicate-helper": /duplicat|formatCents|re-?implement|reuse/i,
  "html-injection": /escap|XSS|inject|HTML/i,
};

/** Files end in .ts.txt so nothing compiles or scans them. A trailing //!name marks a planted defect and is never shown. */
function shop(): Fixture {
  const root = new URL("../bench/review-shop/", import.meta.url);
  const fixture: Fixture = { teams: {}, sources: {}, plants: [], max_reviews: 40 };
  for (const team of ["catalog", "orders", "web"]) {
    fixture.teams[team] = fs.readdirSync(new URL(team + "/", root)).sort().map(name => team + "/" + name.replace(/\.txt$/, ""));
    for (const file of fixture.teams[team]) {
      const lines = fs.readFileSync(fileURLToPath(new URL(file + ".txt", root)), "utf8").trimEnd().split(/\r?\n/);
      fixture.sources[file] = lines.map((line, i) => {
        const [code, name] = line.split(/ \/\/!/);
        if (name) fixture.plants.push({ name, file, line: i + 1, claim: SHOP_CLAIMS[name] });
        return code;
      });
    }
  }
  return fixture;
}
export const FIXTURES = { small: () => small, shop };

export async function benchmark(entry?: ModelEntry, fix = false, { sources, teams, plants, max_reviews }: Fixture = small, live?: ProviderAdapter) {
  const { registry } = createDefaultAdapterRegistry();
  const judge = capped(entry ?? { provider: "judge", model: "judge" }, 5_000 * max_reviews);
  const adapter: ProviderAdapter | undefined = live ?? (entry ? registry.get(entry.provider) : new MockAdapter("judge", req => {
    const part = req.messages[0].content[0];
    if (part.type !== "text") throw Error("Expected text");
    const { context, candidates, already_reported = [] } = JSON.parse(part.text.split("# CONTEXT (JSON)\n")[1]);
    const findings = context.pass === "correctness" && !part.text.includes("corrected client") ?
      plants.slice(already_reported.length).slice(0, 8).map(({ name, file, line }) => ({ file, line, claim: name.replaceAll("-", " "), severity: "major",
        evidence: sources[file][line - 1].slice(0, 240), suggested_fix: "Correct " + name })) : [];
    const json = candidates ? { confirmed: candidates.map((_: unknown, i: number) => i) } : { findings };
    return { json, text: JSON.stringify(json) };
  }));
  if (!adapter) throw Error("Unknown provider");
  const profile = structuredClone(PROFILE);
  const template = profile.team_templates[0];
  profile.team_templates = Object.entries(teams).map(([team_id, files]) => ({ ...structuredClone(template), team_id, name: team_id,
    specialists: [{ ...template.specialists[0], default_count: files.length }] }));
  profile.integration_order = Object.keys(teams);
  const files = Object.keys(sources);
  const seen: string[] = [];
  const fixture = new MockAdapter("fixture", (req, _, ctx) => {
    const part = req.messages[0].content[0];
    if (part.type !== "text") throw Error("Expected text");
    const names = teams[ctx.team_id ?? ""] ?? [];
    const path = names.find(name => part.text.includes("Implement " + name + "\n")) ?? names[0];
    const replacing = part.text.includes("Return a corrected replacement");
    const json = ctx.tier === "specialist" ? { status: "complete",
      deliverable: { path, source: replacing ? "// corrected client" : sources[path].join("\n") },
      assumptions: [], needs: [], self_check: { passed: true, notes: "" } }
      : part.text.startsWith("# DECISION REQUEST: PLAN") ? { action: "approve_suggested", rationale: "Fixture" }
      : part.text.startsWith("# DECISION REQUEST: DECOMPOSE") ? { action: "dispatch_tasks", rationale: "Fixture",
        tasks: names.map(name => ({ specialist_role: "writer", objective: "Implement " + name, output_spec: "TypeScript", acceptance: ["Valid code"] })) }
      : ctx.tier === "team_lead" ? { verdict: "accept", feedback: [], rationale: "Fixture" }
      : { action: "deliver", summary: "Fixture", rationale: "Fixture", gate_results: [{ gate_id: "sentence_ready", passed: true }] };
    return { json, text: JSON.stringify(json) };
  });
  registry.register(fixture);
  registry.register({
    id: adapter.id, policy: adapter.policy, capabilities: adapter.capabilities.bind(adapter),
    validate: adapter.validate.bind(adapter), mapError: adapter.mapError.bind(adapter),
    complete(req, model, ctx) {
      const part = req.messages[0].content[0];
      if (part.type === "text" && part.text.startsWith("# DECISION REQUEST: CHANGE_REVIEW")) {
        if (seen.length >= max_reviews) throw Error("Review request cap reached");
        seen.push(JSON.parse(part.text.split("# CONTEXT (JSON)\n")[1]).context.pass);
        return adapter.complete(req, model, ctx);
      }
      return fixture.complete(req, { provider: "fixture" }, ctx);
    },
  });
  const { coordinator } = createBuildingBlocksServer({ adapters: registry });
  coordinator.profiles.register(profile);
  const result = await runAutonomousSwarm(coordinator, {
    request: "Review a TypeScript shop feature.", profile_hint: profile.profile_id, complexity: "M",
    staffing: { target_teams: Object.keys(teams).length, target_specialists: files.length }, change_review: "full",
    max_model_calls: 16 + max_reviews + 3 * files.length, max_integration_rounds: 1, max_rework_rounds: fix ? 1 : 0,
    init: { skip_validation_pings: true, models: {
      fixture: { provider: "fixture", model: "fixture" },
      judge: judge.entry,
    }, model_bindings: { tiers: { specialist: "fixture", team_lead: "fixture", orchestrator: "judge" } },
    budgets: { token_budget_total: judge.budget, conservative: true, worst_case_output_tokens: judge.max_tokens } },
  });
  if (!result.change_review?.complete) throw Error(JSON.stringify([result.status, result.failure_reason, result.top_issues, seen]));
  const state = coordinator.getSwarm(result.swarm_id).blackboard.kv.autonomy as import("../src/swarm/autonomy-runtime.js").AutonomyState;
  const findings = state.change_review!.findings;
  // Match the line and the wording, since a line can have other defects. Still check claims by hand.
  const about = (p: Plant, f: { file: string; line: number; claim: string }) => f.file === p.file && Math.abs(f.line - p.line) <= 2 && p.claim.test(f.claim);
  const matched = new Set(findings.filter(f => plants.some(p => about(p, f))));
  const cache = Object.entries(state.change_review!.cache);
  const confirmed = cache.filter(([key]) => key.endsWith("-confirmed")).flatMap(([, rows]) => rows);
  const raw = cache.filter(([key]) => !key.endsWith("-confirmed")).flatMap(([, rows]) => rows);
  const refuted = raw.filter(f => f.severity !== "minor" && !confirmed.some(c => c.pass === f.pass && c.file === f.file && c.line === f.line && c.claim === f.claim));
  const names = (list: Plant[]) => list.map(p => p.name);
  const planted = new Set(plants.map(p => p.file));
  return { status: result.status, tokens: result.budget.total_tokens, seen,
    found: names(plants.filter(p => findings.some(f => about(p, f)))),
    missed: names(plants.filter(p => !findings.some(f => about(p, f)))),
    // Planted defects a reviewer reported but the second opinion threw out everywhere.
    wrongly_refuted: names(plants.filter(p => refuted.some(f => about(p, f)) && !findings.some(f => about(p, f)))),
    by_pass: Object.fromEntries([...new Set(raw.map(f => f.pass))].map(pass => [pass, names(plants.filter(p => raw.some(f => f.pass === pass && about(p, f))))])),
    // These reached the limit, so they may have hidden other defects.
    full_reviews: cache.filter(([key, rows]) => !key.endsWith("-confirmed") && rows.length >= MAX_FINDINGS).map(([, rows]) => rows[0].pass),
    on_clean_files: findings.filter(f => !planted.has(f.file)),
    unplanned: findings.filter(f => !matched.has(f)), refuted, findings };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const provider = process.argv[3];
  if (process.argv.length === 2) console.log("Mock harness only", await benchmark());
  else {
    const configured = configuredProviders(process.env);
    if (process.argv[2] !== "--live" || !Object.hasOwn(configured, provider)) throw Error("Use --live with one configured provider");
    const fixture = process.argv[4] ?? "small";
    if (!Object.hasOwn(FIXTURES, fixture)) throw Error("Fixtures: " + Object.keys(FIXTURES).join(", "));
    console.log(await benchmark(configured[provider], false, FIXTURES[fixture as keyof typeof FIXTURES]()));
  }
}
