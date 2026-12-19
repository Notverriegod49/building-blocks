// Regenerates checkpoint-autonomy.json: a compact checkpoint written by the
// real compiled autonomous engine (dist/swarm/autonomy.js runAutonomousSwarm)
// with a deterministic local mock provider. Unlike the coordinator-path
// fixtures (generate.mjs), the autonomous runtime makes real orchestrator and
// team-lead reasoning calls through the shared pipeline, so the checkpoint
// records all three tiers, mailbox consumption at every tier, lead review
// decisions, a refused delivery round, the final passing gates and the
// persisted autonomy_completed completion event.
//
// Run from viewer/:  node fixtures/generate-autonomy.mjs
// Requires the parent repository to be built (npm run build at the repo root).
// The checkpoint is written by the runtime itself via
// BUILDING_BLOCKS_CHECKPOINT_DIR. Only large prompt strings are trimmed
// afterwards (system_prompt / prompt_used); all telemetry fields are verbatim.
// No live providers are contacted: the only registered adapter is the local
// MockAdapter, and validation pings are skipped.
import { pathToFileURL, fileURLToPath } from "node:url";
import { resolve, dirname } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = here;
const load = (file) => import(pathToFileURL(resolve(root, "dist", file + ".js")).href);
const { createBuildingBlocksServer } = await load("server");
const { MockAdapter } = await load("adapters/mock");
const { createDefaultAdapterRegistry } = await load("adapters/index");
const { runAutonomousSwarm } = await load("swarm/autonomy");

const FILE = "checkpoint-autonomy.json";
const FIXED_USAGE = { input_tokens: 1600, output_tokens: 400 };

function requestText(req) {
  return req.messages
    .map((m) => m.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"))
    .join("\n");
}
function lastUserText(req) {
  const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
  return lastUser && lastUser.content[0]?.type === "text" ? lastUser.content[0].text : "";
}
function decisionMarker(req) {
  const match = lastUserText(req).match(/# DECISION REQUEST: (\w+)/);
  return match ? match[1] : "";
}
function parseContext(req) {
  const text = lastUserText(req);
  const idx = text.indexOf("# CONTEXT (JSON)\n");
  if (idx === -1) throw new Error("decision prompt must carry a JSON context block");
  return JSON.parse(text.slice(idx + "# CONTEXT (JSON)\n".length));
}
function specialistObjective(req) {
  const match = lastUserText(req).match(/# \[L5\] YOUR TASK\n([^\n]+)/);
  return match ? match[1] : "";
}

// Compact two-team profile: one specialist per team, two acceptance gates.
// Registered with the real coordinator; the engine plans, spawns, dispatches,
// reviews and merges it exactly as it would a built-in profile.
const profile = {
  profile_id: "viewer_autonomy",
  domain: "Viewer Autonomy Checkpoint",
  description: "Minimal two-team profile for the viewer's autonomous-run fixture.",
  keywords: ["viewer_autonomy"],
  orchestrator_title: "Checkpoint Orchestrator",
  orchestrator_persona: "Plans and integrates the compact checkpoint run.",
  team_templates: [
    {
      team_id: "shape",
      name: "Shape",
      lead_title: "Shape Lead",
      lead_persona: "Decomposes and reviews the base shape work.",
      mandate: "Produce the accepted base shape artifact.",
      specialists: [
        { role_id: "modeler", title: "Shape Modeler", persona: "Produces the base shape artifact.", skills: ["modeling"], typical_tasks: ["block out shape"], outputs: ["base_shape"], default_count: 1 },
      ],
      produces: ["base_shape"],
      consumes: [],
      optional: false,
      scale_rule: "1 modeler",
    },
    {
      team_id: "finish",
      name: "Finish",
      lead_title: "Finish Lead",
      lead_persona: "Decomposes and reviews the finish pass.",
      mandate: "Produce the accepted finish pass artifact.",
      specialists: [
        { role_id: "finisher", title: "Finisher", persona: "Applies the finish pass.", skills: ["finishing"], typical_tasks: ["apply finish"], outputs: ["finished_asset"], default_count: 1 },
      ],
      produces: ["finished_asset"],
      consumes: [],
      optional: false,
      scale_rule: "1 finisher",
    },
  ],
  cross_cutting_teams: [],
  integration_order: ["shape", "finish"],
  acceptance_gates: [
    { gate_id: "gate_shape_lock", owner: "orchestrator", criteria: ["Base shape accepted"] },
    { gate_id: "gate_final_parity", owner: "orchestrator", criteria: ["Finish pass accepted"] },
  ],
  min_staffing: {
    S: { min_teams: 1, min_specialists: 1 },
    M: { min_teams: 1, min_specialists: 1 },
    L: { min_teams: 1, min_specialists: 1 },
    XL: { min_teams: 1, min_specialists: 1 },
  },
};

// Tier-aware deterministic handler: plays orchestrator, lead and specialist
// roles with fixed 1600/400 usage so budget accounting is exact. The scripted
// decisions exercise a revision cycle, a specialist tool message, a refused
// first delivery round (failed gate) and a passing second round.
const messageSent = new Set();
// The integration context reports the CURRENT 1-based round: integrationLoop
// increments state.integration_rounds before building the context, so context,
// emitted events and the persisted counter agree. Key the scripted refusal on
// that context round (1 = first delivery attempt).
async function handler(req, _entry, ctx) {
  if (ctx.tier === "orchestrator") {
    const marker = decisionMarker(req);
    const context = parseContext(req);
    if (marker === "PLAN") {
      return {
        json: {
          action: "approve_suggested",
          rationale: "Compact two-team plan covers the brief.",
          messages: [
            { to: "shape_lead", subject: "kickoff", body: "KICKOFF_731: start from the accepted reference proportions." },
          ],
        },
        usage: FIXED_USAGE,
      };
    }
    const gates = context.gates ?? [];
    if (Number(context.integration_round) === 1) {
      return {
        json: {
          action: "deliver",
          gate_results: gates.map((g) => ({
            gate_id: g.gate_id,
            passed: g.gate_id !== "gate_shape_lock",
            notes: g.gate_id === "gate_shape_lock" ? "First-pass shape parity check rejected." : "Evidence verified against accepted artifacts.",
          })),
          summary: "Compact checkpoint package.",
          rationale: "Attempting delivery; shape lock evidence is incomplete on the first pass.",
        },
        usage: FIXED_USAGE,
      };
    }
    return {
      json: {
        action: "deliver",
        gate_results: gates.map((g) => ({ gate_id: g.gate_id, passed: true, notes: "Evidence verified against accepted artifacts." })),
        summary: "Compact checkpoint package from both teams.",
        rationale: "All tasks accepted, handoffs consumed, gates pass.",
      },
      usage: FIXED_USAGE,
    };
  }

  if (ctx.tier === "team_lead") {
    const marker = decisionMarker(req);
    const context = parseContext(req);
    if (marker === "REVIEW") {
      const objective = String(context.objective ?? "");
      const round = Number(context.round ?? 1);
      if (objective.includes("[REVISION_TARGET]") && round === 1) {
        return {
          json: { verdict: "revise", feedback: ["Include REVISION_FIXED in the deliverable."], rationale: "Acceptance criterion not met on first pass." },
          usage: FIXED_USAGE,
        };
      }
      return { json: { verdict: "accept", feedback: [], rationale: "Meets every acceptance criterion." }, usage: FIXED_USAGE };
    }
    // Lead rounds are 1-based: the initial decomposition is round 1; follow-up
    // rounds (round >= 2, carrying blocked_tasks) consume the mailbox and complete.
    const round = Number(context.round ?? 1);
    if (round > 1 || context.blocked_tasks !== undefined) {
      return { json: { action: "complete", rationale: "Mailbox consumed; no remaining work." }, usage: FIXED_USAGE };
    }
    const teamId = String(context.team_id);
    const specialist = context.specialists[0];
    if (teamId === "shape") {
      return {
        json: {
          action: "dispatch_tasks",
          tasks: [
            {
              specialist_role: specialist.role_id,
              agent_id: specialist.agent_id,
              objective: "Block out the base shape [REVISION_TARGET]",
              output_spec: "JSON artifact object",
              acceptance: ["Artifact present", "Revision feedback applied"],
            },
          ],
          messages: [
            { to: specialist.agent_id, subject: "handoff", body: "HANDOFF_732: use the kickoff proportions for the base shape." },
          ],
          rationale: "One narrow task for the modeler.",
        },
        usage: FIXED_USAGE,
      };
    }
    return {
      json: {
        action: "dispatch_tasks",
        tasks: [
          {
            specialist_role: specialist.role_id,
            agent_id: specialist.agent_id,
            objective: "Apply the finish pass [SEND_MESSAGE]",
            output_spec: "JSON artifact object",
            acceptance: ["Artifact present"],
          },
        ],
        rationale: "One narrow task for the finisher.",
      },
      usage: FIXED_USAGE,
    };
  }

  // specialist
  const objective = specialistObjective(req);
  if (objective.includes("[SEND_MESSAGE]") && !messageSent.has(objective)) {
    messageSent.add(objective);
    return {
      text: "",
      tool_calls: [
        { id: "tc_msg_1", name: "swarm_message", input: { to: "lead", body: "MAILBOX_733: finish pass ready for review.", subject: "status" } },
      ],
      stop_reason: "tool_use",
      usage: FIXED_USAGE,
    };
  }
  const envelope = {
    status: "complete",
    deliverable: {
      summary: `done:${objective.slice(0, 60)}`,
      marker: `ARTIFACT:${objective}`,
      ...(requestText(req).includes("REVISION FEEDBACK") ? { fixed: "REVISION_FIXED" } : {}),
    },
    assumptions: [],
    needs: [],
    self_check: { passed: true, notes: "ok" },
  };
  return { text: JSON.stringify(envelope), json: envelope, usage: FIXED_USAGE };
}

const { registry } = createDefaultAdapterRegistry();
const mock = new MockAdapter("mock", handler);
registry.register(mock);
const { coordinator } = createBuildingBlocksServer({ adapters: registry });
coordinator.profiles.register(profile);

const result = await runAutonomousSwarm(coordinator, {
  request: "viewer_autonomy: compact two-team asset pass with review, mailbox handoffs and gated delivery",
  profile_hint: "viewer_autonomy",
  complexity: "S",
  init: {
    models: { "mock-fast": { provider: "mock", model: "mock-fast", cost_tier: 1, tags: ["general"] } },
    model_bindings: { tiers: { orchestrator: "mock-fast", team_lead: "mock-fast", specialist: "mock-fast" } },
    budgets: { token_budget_total: 200000, cost_ceiling: 50 },
    limits: { max_concurrent_specialists: 4, max_review_rounds: 3, timeout_seconds_per_task: 30 },
    skip_validation_pings: true,
    checkpoint_path: FILE,
  },
});

if (result.status !== "delivered") {
  throw new Error(`Autonomous run did not deliver: ${result.status} (${result.notes.join(" | ")})`);
}
for (const tier of ["orchestrator", "team_lead", "specialist"]) {
  if (!(result.calls_by_tier[tier] > 0)) throw new Error(`No recorded ${tier} calls.`);
}

// Let any trailing scheduler-pump checkpoint writes settle, then scrub only
// large prompt strings and absolute local paths. Telemetry stays verbatim.
await new Promise((r) => setTimeout(r, 100));
const run = JSON.parse(readFileSync(resolve(here, FILE), "utf8"));
if (run.checkpoint_path) run.checkpoint_path = run.checkpoint_path.split(/[\\/]/).pop();
if (run.orchestrator) delete run.orchestrator.system_prompt;
for (const team of Object.values(run.teams || {})) {
  if (team.lead) delete team.lead.system_prompt;
  for (const s of team.specialists || []) delete s.system_prompt;
}
for (const task of Object.values(run.tasks || {})) delete task.prompt_used;
writeFileSync(resolve(here, FILE), JSON.stringify(run, null, 2));

const tiers = run.call_logs.reduce((a, c) => ((a[c.tier] = (a[c.tier] || 0) + 1), a), {});
console.log(FILE, {
  bytes: readFileSync(resolve(here, FILE)).length,
  tasks: Object.keys(run.tasks).length,
  calls: run.call_logs.length,
  tiers,
  events: run.events.length,
  messages: run.blackboard.messages.map((m) => [m.from, m.to, m.consumed_by ?? null]),
  reviews: Object.values(run.tasks).map((t) => [t.task_id, t.reviews.map((r) => r.verdict)]),
  gates: run.final?.gate_results.map((g) => [g.gate_id, g.passed]),
  final: run.final?.status,
});