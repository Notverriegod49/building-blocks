import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { testSigner } from "./approver.js";
import { verified, approvers } from "../src/swarm/approvals.js";
import { terminalText } from "../src/approval-cli.js";
import { deliveryState } from "../src/swarm/partial.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MockAdapter } from "../src/adapters/mock.js";
import { createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import type { AcceptanceGate, CallContext, ModelEntry, NormalizedRequest, RoleProfile } from "../src/types.js";

const FIXED_USAGE = { input_tokens: 1600, output_tokens: 400 };

function lastUserText(req: NormalizedRequest): string {
  const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
  return lastUser && lastUser.content[0]?.type === "text" ? lastUser.content[0].text : "";
}

function parseContext(req: NormalizedRequest): Record<string, unknown> {
  const text = lastUserText(req);
  const idx = text.indexOf("# CONTEXT (JSON)\n");
  return JSON.parse(text.slice(idx + "# CONTEXT (JSON)\n".length)) as Record<string, unknown>;
}

function marker(req: NormalizedRequest): string {
  return lastUserText(req).match(/# DECISION REQUEST: (\w+)/)?.[1] ?? "";
}

function miniProfile(gates: AcceptanceGate[]): RoleProfile {
  return {
    profile_id: "autonomy_gate_test",
    domain: "Autonomy Gate Test",
    description: "Minimal profile for gate enforcement tests.",
    keywords: ["autonomy_gate_test"],
    orchestrator_title: "Test Orchestrator",
    orchestrator_persona: "Coordinates a single test team.",
    team_templates: [
      {
        team_id: "alpha",
        name: "Alpha",
        lead_title: "Alpha Lead",
        lead_persona: "Leads the alpha test team.",
        mandate: "Produce test artifacts.",
        specialists: [
          { role_id: "worker", title: "Worker", persona: "Produces test artifacts.", skills: ["testing"], typical_tasks: ["produce artifact"], outputs: ["artifact"], default_count: 2 },
        ],
        produces: ["artifact"],
        consumes: [],
        optional: false,
        scale_rule: "2 workers",
      },
    ],
    cross_cutting_teams: [],
    integration_order: ["alpha"],
    acceptance_gates: gates,
    min_staffing: {
      S: { min_teams: 1, min_specialists: 1 },
      M: { min_teams: 1, min_specialists: 1 },
      L: { min_teams: 1, min_specialists: 1 },
      XL: { min_teams: 1, min_specialists: 1 },
    },
  };
}

interface HandlerOpts {
  integration: (context: Record<string, unknown>) => Record<string, unknown>;
  leadTasks?: "work" | "empty";
}

function gateMockHandler(opts: HandlerOpts) {
  return async (req: NormalizedRequest, _entry: ModelEntry, ctx: CallContext) => {
    if (ctx.tier === "orchestrator") {
      if (marker(req) === "PLAN") {
        return { json: { action: "approve_suggested", rationale: "Minimal plan approved." }, usage: FIXED_USAGE };
      }
      return { json: opts.integration(parseContext(req)), usage: FIXED_USAGE };
    }
    if (ctx.tier === "team_lead") {
      if (marker(req) === "REVIEW") {
        return { json: { verdict: "accept", feedback: [], rationale: "Meets criteria." }, usage: FIXED_USAGE };
      }
      const context = parseContext(req);
      if (opts.leadTasks === "empty" || Number(context.round ?? 1) > 1) {
        return { json: { action: "complete", rationale: "Nothing to do." }, usage: FIXED_USAGE };
      }
      const specialists = context.specialists as Array<{ agent_id: string; role_id: string }>;
      return {
        json: {
          action: "dispatch_tasks",
          tasks: specialists.map((s) => ({
            specialist_role: s.role_id,
            agent_id: s.agent_id,
            objective: `Produce ${s.role_id} artifact`,
            output_spec: "JSON artifact",
            acceptance: ["Artifact present"],
          })),
          rationale: "One task per worker.",
        },
        usage: FIXED_USAGE,
      };
    }
    const envelope = {
      status: "complete",
      deliverable: { ok: true },
      assumptions: [],
      needs: [],
      self_check: { passed: true, notes: "ok" },
    };
    return { text: JSON.stringify(envelope), json: envelope, usage: FIXED_USAGE };
  };
}

async function setup(opts: HandlerOpts, gates: AcceptanceGate[]) {
  const { registry } = createDefaultAdapterRegistry();
  registry.register(new MockAdapter("mock", gateMockHandler(opts)));
  const { server, coordinator } = createBuildingBlocksServer({ adapters: registry });
  coordinator.profiles.register(miniProfile(gates));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "gates-test", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server, coordinator };
}

function toolJson(res: { content: unknown; isError?: boolean }): Record<string, unknown> {
  assert.ok(!res.isError, `tool errored: ${JSON.stringify(res.content)}`);
  return JSON.parse((res.content as Array<{ text: string }>)[0].text) as Record<string, unknown>;
}

const AUTO_GATE: AcceptanceGate = { gate_id: "gate_auto", owner: "orchestrator", criteria: ["All artifacts accepted"] };
const HUMAN_GATE: AcceptanceGate = { gate_id: "gate_human", owner: "orchestrator", requires_human: true, criteria: ["Human sign-off before release"] };

const NEW_RUN = {
  request: "autonomy_gate_test minimal gated run",
  profile_hint: "autonomy_gate_test",
  complexity: "S",
  models: { "mock-fast": { provider: "mock", model: "mock-fast", cost_tier: 1, tags: ["general"] } },
  model_bindings: { tiers: { orchestrator: "mock-fast", team_lead: "mock-fast", specialist: "mock-fast" } },
  skip_validation_pings: true,
  max_integration_rounds: 2,
};

function deliverAllGates(context: Record<string, unknown>): Record<string, unknown> {
  const gates = (context.gates as Array<{ gate_id: string }>) ?? [];
  return {
    action: "deliver",
    gate_results: gates.map((g) => ({ gate_id: g.gate_id, passed: true, notes: "Model claims pass." })),
    summary: "Ready to deliver.",
    rationale: "All work accepted.",
  };
}

describe("Autonomous gates, human pauses, and bounded limits", () => {
  it("verifies a signed human decision across a pause, resume, delivery and checkpoint edits", async t => {
    assert.throws(() => approvers("bad"), /BUILDING_BLOCKS_APPROVERS/);
    assert.doesNotMatch(terminalText("a\x1b[1m\r\n\u202e\u2067"), /[^ -~]/);
    const signer = await testSigner();
    await assert.rejects(signer.init(), /EEXIST/);
    const before = process.env.BUILDING_BLOCKS_APPROVERS;
    process.env.BUILDING_BLOCKS_APPROVERS = signer.config;
    t.after(() => {
      if (before === undefined) delete process.env.BUILDING_BLOCKS_APPROVERS;
      else process.env.BUILDING_BLOCKS_APPROVERS = before;
    });
    const start = () => setup({ integration: deliverAllGates }, [HUMAN_GATE]);
    const a = await start();
    const name = "swarm_run_autonomous";
    const checkpoint_path = "verified-test.json";
    const first = toolJson(await a.client.callTool({ name, arguments: { ...NEW_RUN, checkpoint_path, partial_delivery: true } }));
    assert.equal(first.status, "awaiting_human");
    const swarm_id = String(first.swarm_id);
    const file = (first.gate_results as any[])[0].approval_request;
    const unsigned = await a.client.callTool({ name, arguments: { swarm_id, human_gate_results: [{ gate_id: HUMAN_GATE.gate_id, passed: true }] } });
    assert.match(JSON.stringify(unsigned.content), /building-blocks approve/);
    await assert.rejects(signer.sign(file, "approve", "wrong"));
    const signed = await signer.sign(file);
    const sw = a.coordinator.getSwarm(swarm_id);
    const gate = sw.blackboard.plan!.gates[0];
    assert.ok(verified(sw, gate, signed));
    assert.ok(!verified(sw, gate, { ...await signer.sign(file, "reject"), passed: true }));
    assert.ok(!verified(sw, { ...gate, criteria: ["changed"] }, signed));
    assert.ok(!verified(sw, { ...gate, gate_id: "another" }, signed));
    sw.swarm_id += "x";
    assert.ok(!verified(sw, gate, signed));
    sw.swarm_id = swarm_id;
    const challenge = sw.approval_challenges![gate.gate_id];
    const original = { ...challenge };
    const prior = sw.gate_evidence;
    sw.gate_evidence = { fake: { passed: true, summary: "tampered" } as any };
    assert.ok(!verified(sw, gate, signed));
    sw.gate_evidence = prior;
    challenge.expires = 1;
    assert.ok(!verified(sw, gate, signed));
    Object.assign(challenge, original, { nonce: "changed" });
    assert.ok(!verified(sw, gate, signed));
    Object.assign(challenge, original);
    await a.client.close();
    await a.server.close();
    const b = await start();
    await b.coordinator.resumeSwarm(checkpoint_path);
    const second = toolJson(await b.client.callTool({ name, arguments: { swarm_id, human_gate_results: [signed] } }));
    assert.equal(second.status, "delivered");
    const result = (second.gate_results as any[])[0];
    assert.equal(result.trust, "human_verified");
    assert.equal(result.approver.name, "operator");
    const delivered = b.coordinator.getSwarm(swarm_id);
    const full = delivered.final!;
    delivered.final = undefined;
    (delivered.blackboard.kv.autonomy as any).status = "awaiting_human";
    assert.ok(deliveryState(delivered).partial);
    const artifact = Object.values(delivered.artifacts!)[0];
    const old = artifact.deliverable;
    artifact.deliverable = "edited";
    assert.ok(!deliveryState(delivered).partial);
    artifact.deliverable = old;
    delivered.final = full;
    await b.client.close();
    await b.server.close();
    process.env.BUILDING_BLOCKS_APPROVERS = (await testSigner()).config;
    const c = await start();
    await assert.rejects(c.coordinator.resumeSwarm(checkpoint_path), /signed approval/);
    await c.client.close();
    await c.server.close();
    process.env.BUILDING_BLOCKS_APPROVERS = signer.config;
    const saved = delivered.checkpoint_path!;
    const edited = JSON.parse(fs.readFileSync(saved, "utf8"));
    edited.final.gate_results[0].signed_decision = "forged";
    fs.writeFileSync(saved, JSON.stringify(edited));
    const d = await start();
    await assert.rejects(d.coordinator.resumeSwarm(checkpoint_path), /signed approval/);
    await d.client.close();
    await d.server.close();
  });

  it("pauses at requires_human gates despite model claims, then delivers after a human decision", async () => {
    const { client, server, coordinator } = await setup({ integration: deliverAllGates }, [AUTO_GATE, HUMAN_GATE]);
    try {
      const first = toolJson(await client.callTool({ name: "swarm_run_autonomous", arguments: NEW_RUN }));
      const swarmId = String(first.swarm_id);
      assert.equal(first.status, "awaiting_human");
      assert.equal(first.final, null, "no delivery while a human gate is pending");
      assert.deepEqual((first.pending_human_gates as AcceptanceGate[]).map((g) => g.gate_id), ["gate_human"]);
      assert.equal(coordinator.getSwarm(swarmId).phase !== "DELIVER", true);

      const second = toolJson(
        await client.callTool({
          name: "swarm_run_autonomous",
          arguments: {
            swarm_id: swarmId,
            human_gate_results: [{ gate_id: "gate_human", passed: true, notes: "User approved release." }],
          },
        })
      );
      assert.equal(second.status, "delivered");
      const gates = second.gate_results as Array<{ gate_id: string; passed: boolean; notes?: string }>;
      const human = gates.find((g) => g.gate_id === "gate_human");
      assert.equal(human?.passed, true);
      assert.equal(human?.notes, "User approved release.");
      assert.equal((second.calls_by_tier as Record<string, number>).orchestrator, 3, "plan + two integration rounds");
      const sw = coordinator.getSwarm(swarmId);
      assert.ok(sw.events.some((e) => e.type === "autonomy_awaiting_human"));
      assert.ok(sw.events.some((e) => e.type === "human_gate_decided"));
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("refuses delivery when the human decision fails the gate", async () => {
    const { client, server } = await setup({ integration: deliverAllGates }, [AUTO_GATE, HUMAN_GATE]);
    try {
      const first = toolJson(await client.callTool({ name: "swarm_run_autonomous", arguments: NEW_RUN }));
      const swarmId = String(first.swarm_id);
      assert.equal(first.status, "awaiting_human");

      const second = toolJson(
        await client.callTool({
          name: "swarm_run_autonomous",
          arguments: {
            swarm_id: swarmId,
            max_integration_rounds: 2,
            human_gate_results: [{ gate_id: "gate_human", passed: false, notes: "User rejected release." }],
          },
        })
      );
      assert.equal(second.status, "terminated");
      assert.equal((second.final as { status: string }).status, "partial_terminated");
      const gates = second.gate_results as Array<{ gate_id: string; passed: boolean }>;
      assert.equal(gates.find((g) => g.gate_id === "gate_human")?.passed, false);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("never delivers when a mandatory gate fails, even if the orchestrator claims deliver", async () => {
    const { client, server, coordinator } = await setup(
      {
        integration: (context) => {
          const gates = (context.gates as Array<{ gate_id: string }>) ?? [];
          return {
            action: "deliver",
            gate_results: gates.map((g) => ({ gate_id: g.gate_id, passed: g.gate_id !== "gate_auto", notes: "Checked." })),
            summary: "Claimed delivery.",
            rationale: "Attempting delivery with a failed gate.",
          };
        },
      },
      [AUTO_GATE]
    );
    try {
      const data = toolJson(await client.callTool({ name: "swarm_run_autonomous", arguments: NEW_RUN }));
      assert.equal(data.status, "terminated");
      assert.equal((data.final as { status: string }).status, "partial_terminated");
      const sw = coordinator.getSwarm(String(data.swarm_id));
      assert.ok(sw.events.filter((e) => e.type === "autonomy_delivery_refused").length >= 1);
      assert.ok(sw.blackboard.issues.some((i) => i.summary.includes("Delivery refused")));
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("never delivers an empty swarm with zero executed specialist work", async () => {
    const { client, server } = await setup({ integration: deliverAllGates, leadTasks: "empty" }, [AUTO_GATE]);
    try {
      const data = toolJson(await client.callTool({ name: "swarm_run_autonomous", arguments: { ...NEW_RUN, complexity: "L" } }));
      assert.equal(data.status, "terminated");
      assert.equal((data.calls_by_tier as Record<string, number>).specialist, 0);
      assert.equal((data.final as { status: string }).status, "partial_terminated");
      assert.ok((data.notes as string[]).some((n) => n.includes("empty swarm")));
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("stops at max_model_calls and terminates with partial results", async () => {
    const { client, server } = await setup({ integration: deliverAllGates }, [AUTO_GATE]);
    try {
      const data = toolJson(
        await client.callTool({ name: "swarm_run_autonomous", arguments: { ...NEW_RUN, max_model_calls: 3 } })
      );
      assert.equal(data.status, "call_cap_reached");
      assert.ok((data.total_model_calls as number) <= 3, `calls ${data.total_model_calls} exceeded cap 3`);
      assert.equal((data.final as { status: string }).status, "partial_terminated");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("resumes a paused run from a checkpoint on a fresh server without re-executing accepted work", async () => {
    const checkpointDir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-autonomy-resume-"));
    const prevDir = process.env.BUILDING_BLOCKS_CHECKPOINT_DIR;
    process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = checkpointDir;
    const first = await setup({ integration: deliverAllGates }, [AUTO_GATE, HUMAN_GATE]);
    let second: Awaited<ReturnType<typeof setup>> | undefined;
    try {
      const run1 = toolJson(
        await first.client.callTool({
          name: "swarm_run_autonomous",
          arguments: { ...NEW_RUN, checkpoint_path: "paused-run.json" },
        })
      );
      const swarmId = String(run1.swarm_id);
      assert.equal(run1.status, "awaiting_human");
      assert.ok(fs.existsSync(path.join(checkpointDir, "paused-run.json")), "checkpoint written");
      const specialistCallsBefore = (run1.calls_by_tier as Record<string, number>).specialist;
      assert.equal(specialistCallsBefore, 1, "S-complexity scales the two-worker template to one specialist");
      await first.client.close();
      await first.server.close();

      // Fresh server process state: resume purely from the checkpoint file.
      second = await setup({ integration: deliverAllGates }, [AUTO_GATE, HUMAN_GATE]);
      const resumeRes = await second.client.callTool({
        name: "swarm_resume",
        arguments: { checkpoint_path: "paused-run.json" },
      });
      const resumed = toolJson(resumeRes);
      assert.equal(resumed.swarm_id, swarmId);
      assert.equal(resumed.has_final, false);

      const run2 = toolJson(
        await second.client.callTool({
          name: "swarm_run_autonomous",
          arguments: {
            swarm_id: swarmId,
            human_gate_results: [{ gate_id: "gate_human", passed: true, notes: "Signed off after restart." }],
          },
        })
      );
      assert.equal(run2.status, "delivered");
      // calls_by_tier is cumulative over the restored call log: unchanged
      // specialist/lead counts prove accepted work was not re-executed.
      const run1Tiers = run1.calls_by_tier as Record<string, number>;
      const run2Tiers = run2.calls_by_tier as Record<string, number>;
      assert.equal(run2Tiers.specialist, run1Tiers.specialist, "accepted work must not re-execute after resume");
      assert.equal(run2Tiers.team_lead, run1Tiers.team_lead, "no duplicate lead decomposition after resume");
      assert.equal(run2Tiers.orchestrator, run1Tiers.orchestrator + 1, "only the integration round runs after resume");
      assert.ok((run2.budget as { total_tokens: number }).total_tokens > 0, "budget restored from checkpoint");
      assert.equal((run2.tasks as { total: number }).total, 1, "no duplicate tasks created after resume");
      assert.deepEqual((run2.tasks as { by_status: Record<string, number> }).by_status, { accepted: 1 });
    } finally {
      await first.client.close().catch(() => {});
      await first.server.close().catch(() => {});
      if (second) {
        await second.client.close();
        await second.server.close();
      }
      if (prevDir === undefined) delete process.env.BUILDING_BLOCKS_CHECKPOINT_DIR;
      else process.env.BUILDING_BLOCKS_CHECKPOINT_DIR = prevDir;
      fs.rmSync(checkpointDir, { recursive: true, force: true });
    }
  });

  it("stops on budget exhaustion without delivering", async () => {
    const { client, server } = await setup({ integration: deliverAllGates }, [AUTO_GATE]);
    try {
      const data = toolJson(
        await client.callTool({
          name: "swarm_run_autonomous",
          arguments: { ...NEW_RUN, budgets: { token_budget_total: 5000, cost_ceiling: 100 } },
        })
      );
      assert.equal(data.status, "budget_exhausted");
      const budget = data.budget as { total_tokens: number };
      assert.ok(budget.total_tokens >= 5000);
      assert.ok(budget.total_tokens <= 7000, "at most one in-flight call may cross the line");
      assert.equal((data.final as { status: string }).status, "partial_terminated");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
