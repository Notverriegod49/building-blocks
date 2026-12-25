/**
 * End-to-end conservative budget admission over MCP (offline, MockAdapter only,
 * no live providers). Complements tests/budget-boundaries.test.ts (tracker and
 * pipeline level) by proving the config wiring through the real MCP tools:
 *
 * - swarm_init AND swarm_run_autonomous accept budgets.conservative +
 *   budgets.worst_case_output_tokens and enforce no-shrink worst-case admission.
 * - Default mode is unchanged: shrink-to-headroom admission with bounded,
 *   non-stacking overshoot exposure, recorded truthfully.
 * - Invalid conservative configurations are rejected before any provider call
 *   (including adapter validation pings) on both MCP paths.
 * - Checkpoints persist the conservative options; swarm_resume restores the
 *   tracker mode and the resumed limit still refuses to shrink.
 * - swarm_status surfaces budget_mode, in-flight reservations, outstanding
 *   exposure, and cumulative truthful overspend.
 *
 * Specialist prompts are deterministic for a fixed request/profile/task spec
 * (no ids or timestamps enter the prompt), so exact token boundaries are
 * constructed from a measured prompt estimate.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDefaultAdapterRegistry, estimateRequestTokens } from "../src/adapters/index.js";
import { MockAdapter, type MockHandler } from "../src/adapters/mock.js";
import { createBuildingBlocksServer } from "../src/server.js";
import type { Capabilities, ModelEntry, NormalizedRequest, RoleProfile, Usage } from "../src/types.js";

const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-budget-mcp-"));
process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = baseDir;
after(() => {
  fs.rmSync(baseDir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

const WORST = 40;
const REQUEST = "bb-budget-mcp probe mission for conservative admission";
const OBJECTIVE = "Produce the probe artifact";
const TASK = { objective: OBJECTIVE, output_spec: "JSON artifact", acceptance: ["Artifact present"] };

const probeProfile: RoleProfile = {
  profile_id: "bb_budget_probe",
  domain: "Budget Probe",
  description: "Minimal profile for conservative budget boundary tests.",
  keywords: ["bb_budget_probe"],
  orchestrator_title: "Probe Orchestrator",
  orchestrator_persona: "Coordinates a single probe team.",
  team_templates: [
    {
      team_id: "alpha",
      name: "Alpha",
      lead_title: "Alpha Lead",
      lead_persona: "Leads the probe team.",
      mandate: "Produce probe artifacts.",
      specialists: [
        { role_id: "worker", title: "Worker", persona: "Produces probe artifacts.", skills: ["testing"], typical_tasks: ["produce artifact"], outputs: ["artifact"], default_count: 1 },
      ],
      produces: ["artifact"],
      consumes: [],
      optional: false,
      scale_rule: "1 worker",
    },
  ],
  cross_cutting_teams: [],
  integration_order: ["alpha"],
  acceptance_gates: [{ gate_id: "gate_probe", owner: "orchestrator", criteria: ["All artifacts accepted"] }],
  min_staffing: {
    S: { min_teams: 1, min_specialists: 1 },
    M: { min_teams: 1, min_specialists: 1 },
    L: { min_teams: 1, min_specialists: 1 },
    XL: { min_teams: 1, min_specialists: 1 },
  },
};

function toolJson(res: { content: unknown; isError?: boolean }): Record<string, unknown> {
  const content = res.content as Array<{ text: string }>;
  return JSON.parse(content[0].text) as Record<string, unknown>;
}

/**
 * Invalid arguments may surface as an isError tool result (SDK >= 1.3x wraps
 * protocol errors) or as a thrown McpError (older SDKs); accept either.
 */
async function expectInvalidToolCall(
  call: () => Promise<{ content: unknown; isError?: boolean }>,
  pattern: RegExp,
  label: string
): Promise<void> {
  let res: { content: unknown; isError?: boolean };
  try {
    res = await call();
  } catch (e) {
    assert.match(e instanceof Error ? e.message : String(e), pattern, label);
    return;
  }
  assert.equal(res.isError, true, `${label}: expected an error result`);
  assert.match((res.content as Array<{ text: string }>)[0].text, pattern, label);
}

function decisionMarker(req: NormalizedRequest): string {
  const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
  const text = lastUser && lastUser.content[0]?.type === "text" ? lastUser.content[0].text : "";
  const match = text.match(/# DECISION REQUEST: (\w+)/);
  return match ? match[1] : "";
}

function parseContext(req: NormalizedRequest): Record<string, unknown> {
  const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
  const text = lastUser && lastUser.content[0]?.type === "text" ? lastUser.content[0].text : "";
  const idx = text.indexOf("# CONTEXT (JSON)\n");
  assert.ok(idx !== -1, "decision prompt must carry a JSON context block");
  return JSON.parse(text.slice(idx + "# CONTEXT (JSON)\n".length)) as Record<string, unknown>;
}

/**
 * Cap-ignoring specialist provider: always reports its full configured worst
 * case (WORST output tokens) regardless of the wire max_tokens, but never
 * beyond the declared worst case. Truthful input usage from the local estimate.
 */
function envelopeHandler(worst: number, gate?: Promise<void>): MockHandler {
  return async (req) => {
    if (gate) await gate;
    const envelope = {
      status: "complete",
      deliverable: { ok: true },
      assumptions: [],
      needs: [],
      self_check: { passed: true, notes: "ok" },
    };
    return {
      text: JSON.stringify(envelope),
      json: envelope,
      usage: { input_tokens: estimateRequestTokens(req), output_tokens: worst },
    };
  };
}

/** Tier-aware autonomous provider: valid decisions at every tier, cap-ignoring usage within the worst case. */
function autonomyHandler(worst: number): MockHandler {
  return async (req, _entry, ctx) => {
    const usage: Usage = { input_tokens: estimateRequestTokens(req), output_tokens: worst };
    if (ctx.tier === "orchestrator") {
      if (decisionMarker(req) === "PLAN") {
        return { json: { action: "approve_suggested", rationale: "Probe plan approved." }, usage };
      }
      const context = parseContext(req);
      const gates = (context.gates as Array<{ gate_id: string }>) ?? [];
      return {
        json: {
          action: "deliver",
          gate_results: gates.map((g) => ({ gate_id: g.gate_id, passed: true, notes: "Evidence verified." })),
          summary: "Probe delivered.",
          rationale: "All tasks accepted.",
        },
        usage,
      };
    }
    if (ctx.tier === "team_lead") {
      const context = parseContext(req);
      if (decisionMarker(req) === "REVIEW") {
        return { json: { verdict: "accept", feedback: [], rationale: "Meets criteria." }, usage };
      }
      if (Number(context.round ?? 1) > 1) {
        return { json: { action: "complete", rationale: "No remaining work." }, usage };
      }
      const specialists = (context.specialists as Array<{ agent_id: string; role_id: string }>) ?? [];
      const tasks = specialists.map((s) => ({
        specialist_role: s.role_id,
        agent_id: s.agent_id,
        objective: `Produce ${s.role_id} probe artifact`,
        output_spec: "JSON artifact",
        acceptance: ["Artifact present"],
      }));
      return { json: { action: "dispatch_tasks", tasks, rationale: "One task per specialist." }, usage };
    }
    const envelope = {
      status: "complete",
      deliverable: { ok: true },
      assumptions: [],
      needs: [],
      self_check: { passed: true, notes: "ok" },
    };
    return { text: JSON.stringify(envelope), json: envelope, usage };
  };
}

async function bareEnv(handler?: MockHandler, caps?: Partial<Capabilities>) {
  const { registry } = createDefaultAdapterRegistry();
  const mock = new MockAdapter("mock", handler ?? envelopeHandler(WORST), caps);
  registry.register(mock);
  const { server, coordinator } = createBuildingBlocksServer({ adapters: registry });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "budget-mcp-test", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  coordinator.profiles.register(probeProfile);
  return { client, server, coordinator, mock };
}

async function closeEnv(env: { client: Client; server: { close: () => Promise<void> } }) {
  await env.client.close();
  await env.server.close();
}

/** Fresh server + initialized probe swarm (plan submitted, team spawned). */
async function probeEnv(opts: {
  budgets?: Record<string, unknown>;
  handler?: MockHandler;
  caps?: Partial<Capabilities>;
  checkpoint_path?: string;
} = {}) {
  const env = await bareEnv(opts.handler, opts.caps);
  const init = toolJson(
    await env.client.callTool({
      name: "swarm_init",
      arguments: {
        request: REQUEST,
        profile_hint: "bb_budget_probe",
        complexity: "L",
        specialist_model: { provider: "mock", model: "mock-fast" },
        host_model_fallback: "specialist_default",
        skip_validation_pings: true,
        ...(opts.budgets ? { budgets: opts.budgets } : {}),
        ...(opts.checkpoint_path ? { checkpoint_path: opts.checkpoint_path } : {}),
      },
    })
  );
  const swarm_id = String(init.swarm_id);
  const planRes = await env.client.callTool({ name: "swarm_plan", arguments: { plan: init.suggested_plan } });
  assert.ok(!planRes.isError, `swarm_plan failed: ${JSON.stringify(planRes.content)}`);
  const spawnRes = await env.client.callTool({ name: "swarm_spawn_team", arguments: { swarm_id } });
  assert.ok(!spawnRes.isError, `swarm_spawn_team failed: ${JSON.stringify(spawnRes.content)}`);
  return { ...env, swarm_id };
}

async function dispatch(env: { client: Client; swarm_id: string }, objective = OBJECTIVE) {
  const res = await env.client.callTool({
    name: "swarm_dispatch",
    arguments: { swarm_id: env.swarm_id, team_id: "alpha", specialist_role: "worker", task: { ...TASK, objective } },
  });
  assert.ok(!res.isError, `swarm_dispatch failed: ${JSON.stringify(res.content)}`);
  return toolJson(res);
}

async function status(env: { client: Client; swarm_id: string }) {
  const res = await env.client.callTool({ name: "swarm_status", arguments: { swarm_id: env.swarm_id } });
  assert.ok(!res.isError, `swarm_status failed: ${JSON.stringify(res.content)}`);
  return toolJson(res);
}

/** Measure the exact specialist prompt estimate for the probe task (default-mode scratch swarm). */
async function measurePromptEstimate(): Promise<number> {
  const env = await probeEnv({ budgets: { token_budget_total: 1_000_000 } });
  try {
    const task = await dispatch(env);
    assert.equal(task.status, "awaiting_review");
    assert.equal(env.mock.calls.length, 1);
    return estimateRequestTokens(env.mock.calls[0].req);
  } finally {
    await closeEnv(env);
  }
}

async function runAutonomous(client: Client, budgets?: Record<string, unknown>) {
  const res = await client.callTool({
    name: "swarm_run_autonomous",
    arguments: {
      request: REQUEST,
      profile_hint: "bb_budget_probe",
      complexity: "L",
      models: { "mock-fast": { provider: "mock", model: "mock-fast", cost_tier: 1, tags: ["general"] } },
      model_bindings: { tiers: { orchestrator: "mock-fast", team_lead: "mock-fast", specialist: "mock-fast" } },
      skip_validation_pings: true,
      ...(budgets ? { budgets } : {}),
    },
  });
  assert.ok(!res.isError, `swarm_run_autonomous failed: ${JSON.stringify(res.content)}`);
  return toolJson(res);
}

describe("Budget boundaries over MCP: conservative opt-in via swarm_init", () => {
  it("funded calls stay within the ceiling, wire caps clamp to the worst case, exposure/overspend stay zero", async () => {
    const env = await probeEnv({
      budgets: { token_budget_total: 1_000_000, conservative: true, worst_case_output_tokens: WORST },
    });
    try {
      const objectives = [OBJECTIVE, `${OBJECTIVE} (variant two)`, `${OBJECTIVE} (variant three, longer)`];
      for (const objective of objectives) {
        const task = await dispatch(env, objective);
        assert.equal(task.status, "awaiting_review", `dispatch failed: ${JSON.stringify(task.error)}`);
        const review = await env.client.callTool({
          name: "swarm_review",
          arguments: { swarm_id: env.swarm_id, task_id: task.task_id, verdict: "accept" },
        });
        assert.ok(!review.isError);
      }
      assert.equal(env.mock.calls.length, 3);
      let expectedTotal = 0;
      for (const call of env.mock.calls) {
        const cap = call.req.params?.max_tokens ?? Infinity;
        assert.ok(cap <= WORST, `wire cap ${cap} must clamp to the configured worst case ${WORST}`);
        expectedTotal += estimateRequestTokens(call.req) + WORST;
      }
      const st = await status(env);
      const budget = st.budget as { total_tokens: number };
      assert.equal(budget.total_tokens, expectedTotal, "settled usage is recorded truthfully");
      assert.ok(budget.total_tokens <= 1_000_000);
      assert.equal(st.budget_mode, "conservative");
      assert.deepEqual(st.budget_reserved, { tokens: 0, cost: 0 });
      assert.deepEqual(st.budget_exposure, { tokens: 0, cost: 0 });
      assert.deepEqual(st.budget_overspend, { tokens: 0, cost: 0, calls: 0 });
    } finally {
      await closeEnv(env);
    }
  });

  it("an unaffordable worst case is refused before any provider call; default mode still shrinks and overshoots truthfully", async () => {
    const estIn = await measurePromptEstimate();
    // Headroom covers the prompt alone but not prompt + worst case: exactly the
    // window where default mode shrinks and conservative mode must refuse.
    const tightBudget = estIn + WORST - 1;

    const conservative = await probeEnv({
      budgets: { token_budget_total: tightBudget, conservative: true, worst_case_output_tokens: WORST },
    });
    try {
      const task = await dispatch(conservative);
      assert.equal(task.status, "failed");
      const error = task.error as { code: string; message: string };
      assert.equal(error.code, "budget_exceeded");
      assert.match(error.message, /never shrinks/);
      assert.equal(conservative.mock.calls.length, 0, "the unaffordable worst case must never reach the provider");
      const st = await status(conservative);
      assert.equal((st.budget as { total_tokens: number }).total_tokens, 0);
      assert.deepEqual(st.budget_reserved, { tokens: 0, cost: 0 });
      assert.equal(st.budget_mode, "conservative");
    } finally {
      await closeEnv(conservative);
    }

    // Contrast: the identical budget in default mode shrinks the reservation,
    // clamps the wire cap, and records the cap-ignoring provider's overshoot.
    const dflt = await probeEnv({ budgets: { token_budget_total: tightBudget } });
    try {
      const task = await dispatch(dflt);
      assert.equal(task.status, "awaiting_review", `default shrink admission must still run: ${JSON.stringify(task.error)}`);
      assert.equal(dflt.mock.calls.length, 1);
      assert.equal(dflt.mock.calls[0].req.params?.max_tokens, WORST - 1, "shrunk reservation clamps the wire cap");
      const st = await status(dflt);
      const budget = st.budget as { total_tokens: number };
      assert.equal(budget.total_tokens, tightBudget + 1, "the cap-ignoring provider's full worst case is recorded truthfully");
      assert.equal(st.budget_mode, "default");
      assert.deepEqual(st.budget_exposure, { tokens: 0, cost: 0 }, "exposure clears once the call settles");
      assert.deepEqual(st.budget_overspend, { tokens: 1, cost: 0, calls: 1 });

      // Further spend is stopped: committed usage alone rules out new calls.
      const callsBefore = dflt.mock.calls.length;
      const next = await dispatch(dflt);
      assert.equal(next.status, "failed");
      assert.equal((next.error as { code: string }).code, "budget_exceeded");
      assert.equal(dflt.mock.calls.length, callsBefore, "no provider contact after the overrun settled");
    } finally {
      await closeEnv(dflt);
    }
  });
});

describe("Budget boundaries over MCP: invalid conservative config rejected before any call", () => {
  const invalidCases: Array<{ budgets: Record<string, unknown>; pattern: RegExp }> = [
    { budgets: { conservative: true }, pattern: /requires budgets\.worst_case_output_tokens/ },
    { budgets: { conservative: true, worst_case_output_tokens: 0 }, pattern: /finite number >= 1/ },
    { budgets: { conservative: true, worst_case_output_tokens: -5 }, pattern: /finite number >= 1/ },
    { budgets: { conservative: true, worst_case_output_tokens: 0.5 }, pattern: /finite number >= 1/ },
    { budgets: { conservative: true, worst_case_output_tokens: "40" }, pattern: /finite number >= 1/ },
    { budgets: { conservative: true, worst_case_output_tokens: null }, pattern: /finite number >= 1/ },
    { budgets: { conservative: "yes", worst_case_output_tokens: WORST }, pattern: /must be a boolean/ },
    { budgets: { worst_case_output_tokens: WORST }, pattern: /only valid with budgets\.conservative: true/ },
    { budgets: { conservative: false, worst_case_output_tokens: WORST }, pattern: /only valid with budgets\.conservative: true/ },
  ];

  it("swarm_init and swarm_run_autonomous reject every invalid combination without touching the provider", async () => {
    const env = await bareEnv();
    try {
      for (const { budgets, pattern } of invalidCases) {
        await expectInvalidToolCall(
          () =>
            env.client.callTool({
              name: "swarm_init",
              arguments: {
                request: REQUEST,
                specialist_model: { provider: "mock", model: "mock-fast" },
                skip_validation_pings: true,
                budgets,
              },
            }),
          pattern,
          `swarm_init must reject ${JSON.stringify(budgets)}`
        );
        await expectInvalidToolCall(
          () =>
            env.client.callTool({
              name: "swarm_run_autonomous",
              arguments: {
                request: REQUEST,
                specialist_model: { provider: "mock", model: "mock-fast" },
                skip_validation_pings: true,
                budgets,
              },
            }),
          pattern,
          `swarm_run_autonomous must reject ${JSON.stringify(budgets)}`
        );
      }
      assert.equal(env.mock.calls.length, 0, "no provider call may happen for invalid config");
      assert.deepEqual(env.coordinator.listSwarms(), [], "no swarm may be created from invalid config");
    } finally {
      await closeEnv(env);
    }
  });

  it("coordinator.initSwarm rejects invalid budgets before adapter validation pings", async () => {
    const { registry } = createDefaultAdapterRegistry();
    const mock = new MockAdapter("mock");
    let validateCalls = 0;
    const origValidate = mock.validate.bind(mock);
    mock.validate = async (entry: ModelEntry) => {
      validateCalls += 1;
      return origValidate(entry);
    };
    registry.register(mock);
    const { server, coordinator } = createBuildingBlocksServer({ adapters: registry });
    try {
      await assert.rejects(
        () =>
          coordinator.initSwarm({
            request: REQUEST,
            specialist_model: { provider: "mock", model: "mock-fast" },
            skip_validation_pings: false,
            budgets: { conservative: true },
          }),
        /worst_case_output_tokens/
      );
      assert.equal(validateCalls, 0, "rejection must precede the validation checklist's adapter pings");
      assert.equal(mock.calls.length, 0);
    } finally {
      await server.close();
    }
  });
});

describe("Budget boundaries over MCP: conservative opt-in via swarm_run_autonomous", () => {
  it("conservative runs stay within the ceiling; a tight budget stops after the funded worst case; default runs are unchanged", async () => {
    // (a) Generous conservative budget: the full run delivers, every wire cap
    // clamps to the worst case, and settled totals are truthful and <= limit.
    const generous = await bareEnv(autonomyHandler(WORST));
    let firstCallCost: number;
    try {
      const result = await runAutonomous(generous.client, {
        token_budget_total: 1_000_000,
        conservative: true,
        worst_case_output_tokens: WORST,
      });
      assert.equal(result.status, "delivered", `conservative run must deliver: ${JSON.stringify(result.notes)}`);
      assert.ok(generous.mock.calls.length >= 5, "orchestrator, lead, and specialist tiers all made real calls");
      let expectedTotal = 0;
      for (const call of generous.mock.calls) {
        assert.ok((call.req.params?.max_tokens ?? Infinity) <= WORST, "every tier's wire cap clamps to the worst case");
        expectedTotal += estimateRequestTokens(call.req) + WORST;
      }
      const budget = result.budget as { total_tokens: number };
      assert.equal(budget.total_tokens, expectedTotal);
      assert.ok(budget.total_tokens <= 1_000_000);
      assert.deepEqual(result.budget_exposure, { tokens: 0, cost: 0 });
      assert.deepEqual(result.budget_overspend, { tokens: 0, cost: 0, calls: 0 });
      firstCallCost = estimateRequestTokens(generous.mock.calls[0].req) + WORST;
    } finally {
      await closeEnv(generous);
    }

    // (b) Tight conservative budget equal to the first call's full worst case:
    // exactly one call is funded, the run terminates budget_exhausted, and the
    // cap-ignoring provider never pushes totals past the ceiling.
    const tight = await bareEnv(autonomyHandler(WORST));
    try {
      const result = await runAutonomous(tight.client, {
        token_budget_total: firstCallCost,
        conservative: true,
        worst_case_output_tokens: WORST,
      });
      assert.equal(result.status, "budget_exhausted");
      assert.equal(tight.mock.calls.length, 1, "only the affordable worst case reaches the provider");
      const budget = result.budget as { total_tokens: number; token_budget_total: number };
      // The prompt states the budget, so its size depends on the number of digits.
      assert.equal(budget.total_tokens, estimateRequestTokens(tight.mock.calls[0].req) + WORST);
      assert.ok(budget.total_tokens <= budget.token_budget_total, "settled totals stay within the ceiling");
      assert.deepEqual(result.budget_exposure, { tokens: 0, cost: 0 });
      assert.deepEqual(result.budget_overspend, { tokens: 0, cost: 0, calls: 0 });
    } finally {
      await closeEnv(tight);
    }

    // (c) Default mode is unchanged: the same run delivers and wire caps are
    // NOT clamped to the conservative worst case.
    const dflt = await bareEnv(autonomyHandler(WORST));
    try {
      const result = await runAutonomous(dflt.client, { token_budget_total: 1_000_000 });
      assert.equal(result.status, "delivered");
      assert.ok(
        dflt.mock.calls.some((c) => (c.req.params?.max_tokens ?? 0) > WORST),
        "default mode must not clamp wire caps to the conservative worst case"
      );
      assert.deepEqual(result.budget_overspend, { tokens: 0, cost: 0, calls: 0 });
    } finally {
      await closeEnv(dflt);
    }
  });
});

describe("Budget boundaries over MCP: checkpoint persistence and resume", () => {
  it("swarm_resume restores conservative options and the resumed limit still refuses to shrink", async () => {
    const estIn = await measurePromptEstimate();
    // Funds exactly one worst-case call, leaving headroom inside the shrink
    // window (prompt fits, prompt + worst case does not) for the next call.
    const budgetTotal = 2 * estIn + 2 * WORST - 1;
    const checkpointName = "bb-mcp-conservative.json";
    const settled1 = estIn + WORST;

    const original = await probeEnv({
      budgets: { token_budget_total: budgetTotal, conservative: true, worst_case_output_tokens: WORST },
      checkpoint_path: checkpointName,
    });
    let taskId: string;
    try {
      const task = await dispatch(original);
      assert.equal(task.status, "awaiting_review");
      taskId = String(task.task_id);
      const review = await original.client.callTool({
        name: "swarm_review",
        arguments: { swarm_id: original.swarm_id, task_id: taskId, verdict: "accept" },
      });
      assert.ok(!review.isError);
      const st = await status(original);
      assert.equal((st.budget as { total_tokens: number }).total_tokens, settled1);
      assert.equal(st.budget_mode, "conservative");
    } finally {
      await closeEnv(original);
    }

    // The checkpoint persists the conservative options alongside the snapshot.
    const cp = JSON.parse(fs.readFileSync(path.join(baseDir, checkpointName), "utf-8"));
    assert.equal(cp.config.budgets.conservative, true);
    assert.equal(cp.config.budgets.worst_case_output_tokens, WORST);
    assert.equal(cp.budget_snapshot.total_tokens, settled1);
    assert.equal(cp.tasks[taskId].status, "accepted");

    // Fresh server (empty memory): resume restores accounting AND tracker mode.
    const resumed = await bareEnv();
    try {
      const resumeRes = await resumed.client.callTool({
        name: "swarm_resume",
        arguments: { checkpoint_path: checkpointName },
      });
      assert.ok(!resumeRes.isError, `swarm_resume failed: ${JSON.stringify(resumeRes.content)}`);
      const resume = toolJson(resumeRes);
      assert.equal(resume.swarm_id, cp.swarm_id);
      const env = { client: resumed.client, swarm_id: String(resume.swarm_id) };

      const st = await status(env);
      assert.equal((st.budget as { total_tokens: number }).total_tokens, settled1, "committed usage is restored");
      assert.equal(st.budget_mode, "conservative", "tracker options are restored from the checkpoint");
      assert.equal(resumed.mock.calls.length, 0, "resume never re-executes accepted work");

      // Remaining headroom covers the prompt but not the full worst case: the
      // resumed conservative tracker must refuse without contacting the provider.
      const task = await dispatch(env);
      assert.equal(task.status, "failed");
      const error = task.error as { code: string; message: string };
      assert.equal(error.code, "budget_exceeded");
      assert.match(error.message, /never shrinks/);
      assert.equal(resumed.mock.calls.length, 0, "the resumed conservative limit still blocks provider contact");
      assert.equal((st.budget as { total_tokens: number }).total_tokens, settled1);

      // Continuing autonomously is also refused: no tier can afford its worst
      // case in the remaining headroom, so the run terminates without spend.
      const cont = await resumed.client.callTool({
        name: "swarm_run_autonomous",
        arguments: { swarm_id: env.swarm_id },
      });
      assert.ok(!cont.isError, `continue run failed: ${JSON.stringify(cont.content)}`);
      const contData = toolJson(cont);
      assert.equal(contData.status, "budget_exhausted");
      assert.equal(resumed.mock.calls.length, 0, "the resumed conservative limit applies to autonomous reasoning too");
      assert.equal((contData.budget as { total_tokens: number }).total_tokens, settled1);
    } finally {
      await closeEnv(resumed);
    }
  });

  it("checkpoints with invalid conservative budgets are rejected on resume", async () => {
    const checkpointName = "bb-mcp-tamper-source.json";
    const env = await probeEnv({
      budgets: { token_budget_total: 1_000_000, conservative: true, worst_case_output_tokens: WORST },
      checkpoint_path: checkpointName,
    });
    await closeEnv(env);
    const source = JSON.parse(fs.readFileSync(path.join(baseDir, checkpointName), "utf-8"));

    const tamperedMissing = structuredClone(source);
    delete tamperedMissing.config.budgets.worst_case_output_tokens;
    fs.writeFileSync(path.join(baseDir, "bb-mcp-tampered-missing.json"), JSON.stringify(tamperedMissing), "utf-8");

    const tamperedType = structuredClone(source);
    tamperedType.config.budgets.conservative = "yes";
    fs.writeFileSync(path.join(baseDir, "bb-mcp-tampered-type.json"), JSON.stringify(tamperedType), "utf-8");

    const resumed = await bareEnv();
    try {
      for (const name of ["bb-mcp-tampered-missing.json", "bb-mcp-tampered-type.json"]) {
        const res = await resumed.client.callTool({ name: "swarm_resume", arguments: { checkpoint_path: name } });
        assert.equal(res.isError, true, `tampered checkpoint ${name} must be refused`);
        assert.match((toolJson(res).error as string), /invalid budget options/);
      }
      assert.deepEqual(resumed.coordinator.listSwarms(), []);
      assert.equal(resumed.mock.calls.length, 0);
    } finally {
      await closeEnv(resumed);
    }
  });
});

describe("Budget boundaries over MCP: live exposure visibility via swarm_status", () => {
  it("default mode reports outstanding exposure while a shrunk call is in flight; conservative mode reports zero", async () => {
    const estIn = await measurePromptEstimate();
    const tightBudget = estIn + WORST - 1;

    // Default mode: the in-flight shrunk reservation holds all headroom and
    // exposes exactly the unreserved remainder of its full estimate. The mock's
    // max_output_tokens equals WORST so the default output estimate matches the
    // conservative worst case (apples-to-apples admission comparison).
    let releaseDefault!: () => void;
    const defaultGate = new Promise<void>((r) => { releaseDefault = r; });
    const dflt = await probeEnv({
      budgets: { token_budget_total: tightBudget },
      handler: envelopeHandler(WORST, defaultGate),
      caps: { max_output_tokens: WORST },
    });
    try {
      const pending = dflt.client.callTool({
        name: "swarm_dispatch",
        arguments: { swarm_id: dflt.swarm_id, team_id: "alpha", specialist_role: "worker", task: TASK },
      });
      await waitFor(() => dflt.mock.calls.length === 1);
      const live = await status(dflt);
      assert.equal(live.budget_mode, "default");
      assert.equal((live.budget_reserved as { tokens: number }).tokens, tightBudget, "the shrunk reservation holds all remaining headroom");
      assert.deepEqual(live.budget_exposure, { tokens: 1, cost: 0 }, "exposure = full estimate - reserved, visible while in flight");
      releaseDefault();
      const task = toolJson(await pending);
      assert.equal(task.status, "awaiting_review");
      const settled = await status(dflt);
      assert.deepEqual(settled.budget_exposure, { tokens: 0, cost: 0 });
      assert.deepEqual(settled.budget_overspend, { tokens: 1, cost: 0, calls: 1 });
    } finally {
      releaseDefault();
      await closeEnv(dflt);
    }

    // Conservative mode: the reservation never shrinks, so exposure is always
    // zero even while the call is in flight.
    let releaseConservative!: () => void;
    const conservativeGate = new Promise<void>((r) => { releaseConservative = r; });
    const cons = await probeEnv({
      budgets: { token_budget_total: 1_000_000, conservative: true, worst_case_output_tokens: WORST },
      handler: envelopeHandler(WORST, conservativeGate),
      caps: { max_output_tokens: WORST },
    });
    try {
      const pending = cons.client.callTool({
        name: "swarm_dispatch",
        arguments: { swarm_id: cons.swarm_id, team_id: "alpha", specialist_role: "worker", task: TASK },
      });
      await waitFor(() => cons.mock.calls.length === 1);
      const live = await status(cons);
      assert.equal(live.budget_mode, "conservative");
      assert.equal((live.budget_reserved as { tokens: number }).tokens, estIn + WORST, "the full worst case is reserved");
      assert.deepEqual(live.budget_exposure, { tokens: 0, cost: 0 });
      releaseConservative();
      const task = toolJson(await pending);
      assert.equal(task.status, "awaiting_review");
      const settled = await status(cons);
      assert.deepEqual(settled.budget_exposure, { tokens: 0, cost: 0 });
      assert.deepEqual(settled.budget_overspend, { tokens: 0, cost: 0, calls: 0 });
    } finally {
      releaseConservative();
      await closeEnv(cons);
    }
  });
});
