import { pathToFileURL } from "node:url";
import { configuredProviders, PROFILE } from "./provider-smoke.js";
import { createDefaultAdapterRegistry, MockAdapter } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { runAutonomousSwarm } from "../src/swarm/autonomy.js";
import type { ModelEntry } from "../src/types.js";

const sources = {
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
const plants = [
  ["inconsistent missing-name error", "client.ts", 4],
  ["duplicated helper", "client.ts", 2],
  ["stale field", "client.ts", 5],
  ["missing validation", "client.ts", 8],
  ["missing test", "client.ts", 7],
] as const;

export async function benchmark(entry?: ModelEntry, fix = false) {
  const { registry } = createDefaultAdapterRegistry();
  const adapter = entry ? registry.get(entry.provider) : new MockAdapter("judge", req => {
    const part = req.messages[0].content[0];
    if (part.type !== "text") throw Error("Expected text");
    const { context, candidates } = JSON.parse(part.text.split("# CONTEXT (JSON)\n")[1]);
    const findings = context.pass === "correctness" && !part.text.includes("corrected client") ?
      plants.map(([claim, file, line]) => ({ file, line, claim, severity: "major",
        evidence: sources[file][line - 1], suggested_fix: "Correct " + claim })) : [];
    const json = candidates ? { confirmed: candidates.map((_: unknown, i: number) => i) } : { findings };
    return { json, text: JSON.stringify(json) };
  });
  if (!adapter) throw Error("Unknown provider");
  const profile = structuredClone(PROFILE);
  profile.team_templates.push({ ...structuredClone(profile.team_templates[0]), team_id: "client", name: "Client" });
  profile.integration_order.push("client");
  profile.team_templates[0].specialists[0].default_count = 2;
  const seen: string[] = [];
  const fixture = new MockAdapter("fixture", (req, _, ctx) => {
    const part = req.messages[0].content[0];
    if (part.type !== "text") throw Error("Expected text");
    const names = ctx.team_id === "client" ? ["client.ts"] : ["api.ts", "clean.ts"];
    const path = names.find(name => part.text.includes("Implement " + name)) ?? "client.ts";
    const replacing = part.text.includes("Return a corrected replacement");
    const json = ctx.tier === "specialist" ? { status: "complete",
      deliverable: { path, source: replacing ? "// corrected client" : sources[path as keyof typeof sources].join("\n") },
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
        if (seen.length >= 12) throw Error("Review request cap reached");
        seen.push(JSON.parse(part.text.split("# CONTEXT (JSON)\n")[1]).context.pass);
        return adapter.complete(req, model, ctx);
      }
      return fixture.complete(req, { provider: "fixture" }, ctx);
    },
  });
  const { coordinator } = createBuildingBlocksServer({ adapters: registry });
  coordinator.profiles.register(profile);
  const result = await runAutonomousSwarm(coordinator, {
    request: "Review a TypeScript inventory feature.", profile_hint: profile.profile_id, complexity: "M",
    staffing: { target_teams: 2, target_specialists: 3 }, change_review: "full",
    max_model_calls: 28, max_integration_rounds: 1, max_rework_rounds: fix ? 1 : 0,
    init: { skip_validation_pings: true, models: {
      fixture: { provider: "fixture", model: "fixture" },
      judge: { ...(entry ?? { provider: "judge", model: "judge" }), params: { max_tokens: 2048 } },
    }, model_bindings: { tiers: { specialist: "fixture", team_lead: "fixture", orchestrator: "judge" } },
    budgets: { token_budget_total: 60000, conservative: true, worst_case_output_tokens: 2048 } },
  });
  if (!result.change_review?.complete) throw Error(JSON.stringify([result.status, result.failure_reason, result.top_issues, seen]));
  const state = coordinator.getSwarm(result.swarm_id).blackboard.kv.autonomy as import("../src/swarm/autonomy-runtime.js").AutonomyState;
  const findings = state.change_review!.findings;
  const remaining = new Set(plants);
  const falseAlarms = findings.filter(f => {
    const hit = [...remaining].find(([, file, line]) => f.file === file && f.line === line);
    if (hit) remaining.delete(hit);
    return !hit;
  });
  return { status: result.status, seen, found: plants.filter(p => !remaining.has(p)).map(p => p[0]),
    missed: [...remaining].map(p => p[0]), falseAlarms, findings };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const provider = process.argv[3];
  if (process.argv.length === 2) console.log("Mock harness only", await benchmark());
  else {
    const configured = configuredProviders(process.env);
    if (process.argv[2] !== "--live" || !Object.hasOwn(configured, provider)) throw Error("Use --live with one configured provider");
    console.log(await benchmark(configured[provider]));
  }
}
