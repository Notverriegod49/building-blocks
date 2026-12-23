/**
 * What typical coding requests cost with the staffing the server suggests.
 * The mock planner approves the suggestion, each specialist gets one task, and
 * each task names one upstream result when there is any,
 * so this measures staffing and prompts, not how a real model plans.
 */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MockAdapter } from "../src/adapters/mock.js";
import { createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";

const REQUESTS = [
  "Fix the typo in the login error message of the web app",
  "Add input validation to the signup API endpoint",
  "Build a REST API for todos with auth and tests",
  "Migrate 60 React class components to hooks",
  "Build a full-stack web app for inventory",
];
const tokens = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value)).length / 4;

for (const request of REQUESTS) {
  let input = 0;
  const { registry } = createDefaultAdapterRegistry();
  registry.register(new MockAdapter("mock", async (req, _, ctx) => {
    input += tokens(req);
    const part = req.messages.at(-1)!.content[0];
    const text = part.type === "text" ? part.text : "";
    const kind = ctx.tier === "specialist" ? "WORK" : text.match(/# DECISION REQUEST: (\w+)/)![1];
    const context = kind === "WORK" ? {} : JSON.parse(text.split("# CONTEXT (JSON)\n")[1]);
    const upstream = Object.values((context.upstream_artifacts ?? {}) as Record<string, { task_id: string }[]>).flat();
    const json = kind === "PLAN" ? { action: "approve_suggested", rationale: "Fits" }
      : kind === "DECOMPOSE" ? { action: "dispatch_tasks", rationale: "Independent parts", tasks: context.specialists.map((s: { role_id: string; agent_id: string }, i: number) => (
        { specialist_role: s.role_id, agent_id: s.agent_id, objective: `Do part ${i} for ${context.team_id}`, output_spec: "Files changed", acceptance: ["It works"],
          ...(upstream.length ? { depends_on: [upstream[i % upstream.length].task_id] } : {}) })) }
      : kind === "REVIEW_BATCH" ? { reviews: context.tasks.map((t: { task_id: string; attempt: number }) => ({ task_id: t.task_id, attempt: t.attempt, verdict: "accept", feedback: [], rationale: "Meets the criteria" })) }
      : kind === "REVIEW" ? { verdict: "accept", feedback: [], rationale: "Meets the criteria" }
      : kind === "WORK" ? { status: "complete", deliverable: { code: "export const value = 1;\n".repeat(40) }, assumptions: [], needs: [], self_check: { passed: true, notes: "" } }
      : { action: "deliver", summary: "Done", rationale: "Complete", gate_results: context.gates.map((g: { gate_id: string }) => ({ gate_id: g.gate_id, passed: true })) };
    return { text: JSON.stringify(json), json, usage: { input_tokens: 1000, output_tokens: 200 } };
  }));
  const { server } = createBuildingBlocksServer({ adapters: registry });
  const client = new Client({ name: "sizes", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const result = await client.callTool({ name: "swarm_run_autonomous", arguments: {
    request, result_mode: "summary", skip_validation_pings: true,
    // Requests that match no profile would need a plan written by hand.
    models: { local: { provider: "mock", model: "local", tags: ["code", "reasoning", "general"], cost_tier: 1 } },
    model_bindings: { tiers: { orchestrator: "local", team_lead: "local", specialist: "local" } },
    budgets: { token_budget_total: 10_000_000 }, max_model_calls: 1000,
  } }, undefined, { timeout: 60_000 });
  const run = JSON.parse((result.content as { text: string }[])[0].text);
  assert.equal(run.status, "delivered", JSON.stringify([run.failure_reason, run.notes, run.top_issues]));
  console.log(`${request}: ${run.total_model_calls} calls, ${Math.round(input)} input tokens`);
  await client.close();
  await server.close();
}
