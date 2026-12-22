/** Only REVIEW requests reach the selected provider. Each arm has its own smoke caps. */
import { pathToFileURL } from "node:url";
import { CAPS, configuredProviders, PROFILE } from "./provider-smoke.js";
import { createDefaultAdapterRegistry, MockAdapter } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { runAutonomousSwarm } from "../src/swarm/autonomy.js";
import type { ModelEntry, ProviderAdapter } from "../src/types.js";

const cases = [
  { sentence: "The parcel weighs 12 kg.", defect: false },
  { sentence: "The parcel weighs 21 kg.", defect: true },
  { sentence: "The parcel weighs 12 lb.", defect: true },
];

export async function compareReviews(entry: ModelEntry, mock?: ProviderAdapter) {
  const rows = cases.map(c => ({ ...c, verdicts: [] as string[] }));
  for (const size of [1, 4]) {
    const { registry } = createDefaultAdapterRegistry();
    const reviewer = mock ?? registry.get(entry.provider);
    if (!reviewer || reviewer.id !== entry.provider) throw new Error("Unknown review provider");
    let index = 0, batches = 0, singles = 0;
    const fixture = new MockAdapter("fixture", (req, _, ctx) => {
      const part = req.messages[0].content[0];
      const plan = part.type === "text" && part.text.includes("REQUEST: PLAN");
      const json = ctx.tier === "specialist" ? { status: "complete", deliverable: { sentence: cases[index++].sentence },
        assumptions: [], needs: [], self_check: { passed: true, notes: "" } }
        : ctx.tier === "team_lead" ? { action: "dispatch_tasks", rationale: "Independent copies",
          tasks: cases.map((_, i) => ({ specialist_role: "writer", objective: "Write parcel notice " + (i + 1),
            output_spec: "One English sentence", acceptance: ["State the weight as exactly 12 kg."] })) }
        : plan ? { action: "approve_suggested", rationale: "OK" }
        : { action: "terminate", rationale: "End of comparison" };
      return { json, text: JSON.stringify(json) };
    });
    registry.register(fixture);
    registry.register({
      id: reviewer.id, policy: reviewer.policy, capabilities: reviewer.capabilities.bind(reviewer),
      validate: reviewer.validate.bind(reviewer), mapError: reviewer.mapError.bind(reviewer),
      complete(req, model, ctx) {
        const part = req.messages[0].content[0];
        const marker = part.type === "text" ? part.text.split("\n")[0] : "";
        if (marker.endsWith(": DECOMPOSE")) return fixture.complete(req, { provider: "fixture" }, ctx);
        if (marker.endsWith(": REVIEW_BATCH")) batches++;
        else if (marker.endsWith(": REVIEW")) singles++;
        else throw new Error("Unexpected provider request");
        return reviewer.complete(req, model, ctx);
      },
    });
    const { coordinator } = createBuildingBlocksServer({ adapters: registry });
    const profile = structuredClone(PROFILE);
    profile.team_templates[0].specialists[0].default_count = 3;
    profile.team_templates[0].mandate = "Prepare three parcel notices.";
    profile.team_templates[0].lead_persona = "Review each notice against its acceptance criteria.";
    profile.acceptance_gates[0].criteria = ["Each notice states the correct weight."];
    coordinator.profiles.register(profile);
    const result = await runAutonomousSwarm(coordinator, {
      request: "Write three independent parcel notices.", staffing: { target_specialists: 3 }, complexity: "M", profile_hint: profile.profile_id,
      max_model_calls: CAPS.max_model_calls, max_lead_rounds: 1, max_integration_rounds: 1,
      init: {
        skip_validation_pings: true, limits: { review_batch_size: size, max_review_rounds: 1 },
        models: { fixture: { provider: "fixture", model: "fixture" }, reviewer: { ...entry, params: { max_tokens: CAPS.max_output_tokens } } },
        model_bindings: { tiers: { specialist: "fixture", orchestrator: "fixture", team_lead: "reviewer" } },
        budgets: { token_budget_total: CAPS.token_budget_total },
      },
    });
    const tasks = Object.values(coordinator.getSwarm(result.swarm_id).tasks);
    if (tasks.length !== cases.length || (size > 1 && (!batches || singles)) || (size === 1 && singles < cases.length))
      throw new Error("Incomplete comparison or single fallback: " + JSON.stringify([result.status,result.failure_reason,tasks.length,batches,singles,result.top_issues]));
    for (const row of rows) {
      const task = tasks.find(t => (t.envelope?.deliverable as { sentence?: string })?.sentence === row.sentence);
      if (!task?.reviews.length) throw new Error("Missing verdict: " + result.status);
      row.verdicts.push(task.reviews[0].verdict);
    }
  }
  return rows.map(({ sentence, defect, verdicts: [single, batch] }) => ({ sentence, defect, single, batch }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const provider = process.argv[2];
  const configured = configuredProviders(process.env);
  if (!Object.hasOwn(configured, provider)) throw new Error("Name one configured smoke provider.");
  console.table(await compareReviews(configured[provider]));
}
