import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MockAdapter } from "../src/adapters/mock.js";
import { createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { createBuildingBlocksServer } from "../src/server.js";
import { MEDIEVAL_KNIGHT_EXAMPLE } from "../src/profiles/examples.js";

describe("SwarmCoordinator & MCP Server End-to-End", () => {
  it("exposes all 23 tools, resources, prompts, and runs a full medieval knight swarm lifecycle", async () => {
    const { registry } = createDefaultAdapterRegistry();
    registry.register(new MockAdapter("mock"));

    const { server, coordinator } = createBuildingBlocksServer({ adapters: registry });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    // 1. Verify all 23 tools (15 core + validate_plan + runtime additions: run_queued, resume, run_autonomous, log, job_status, job_cancel)
    const toolsRes = await client.listTools();
    const toolNames = toolsRes.tools.map((t) => t.name).sort();
    assert.equal(toolNames.length, 23, `Expected 23 tools, got: ${toolNames.join(", ")}`);
    for (const expected of [
      "swarm_init", "swarm_plan", "swarm_spawn_team", "swarm_dispatch", "swarm_status",
      "swarm_review", "swarm_message", "swarm_contract_update", "swarm_merge",
      "swarm_list_profiles", "swarm_register_profile", "swarm_list_models",
      "swarm_register_model", "swarm_set_binding", "swarm_terminate",
      "swarm_run_queued", "swarm_resume", "swarm_run_autonomous", "swarm_log", "swarm_job_status", "swarm_job_cancel",
    ]) {
      assert.ok(toolNames.includes(expected), `Missing tool: ${expected}`);
    }

    // 2. Verify all 3 prompts
    const promptsRes = await client.listPrompts();
    assert.deepEqual(
      promptsRes.prompts.map((p) => p.name).sort(),
      ["swarm_postmortem", "swarm_review_all", "swarm_start"]
    );

    // 3. Verify static resources (profiles + worked example)
    const profilesRead = await client.readResource({ uri: "swarm://profiles" });
    const profiles = JSON.parse((profilesRead.contents[0] as { text: string }).text) as Array<{ profile_id: string }>;
    assert.equal(profiles.length, 8);
    const builtin = coordinator.profiles.get(profiles[0].profile_id)!;
    const denied = await client.callTool({ name: "swarm_register_profile", arguments: {
      profile: { ...builtin, acceptance_gates: [] },
    } });
    assert.equal(denied.isError, true);
    assert.deepEqual(coordinator.profiles.get(builtin.profile_id), builtin);

    const exampleRead = await client.readResource({ uri: "swarm://examples/medieval_knight" });
    const example = JSON.parse((exampleRead.contents[0] as { text: string }).text);
    assert.equal(example.teams.length, 10);

    // 4. Initialize medieval knight swarm via shorthand specialist_model
    const initCall = await client.callTool({
      name: "swarm_init",
      arguments: {
        request: "Create an advanced 3D model of a medieval knight, battle-worn, game-ready",
        specialist_model: { provider: "mock", model: "mock-fast" },
        // Some QA roles hint at the host model; fall back to the mock when the
        // in-memory client does not advertise MCP sampling.
        host_model_fallback: "specialist_default",
        skip_validation_pings: true,
      },
    });
    const initData = JSON.parse((initCall.content as Array<{ text: string }>)[0].text);
    assert.equal(initData.classification.profile_id, "3d_character");
    assert.equal(initData.classification.complexity, "L");
    assert.ok(initData.suggested_plan.teams.length >= 9, "Should staff enough teams for L-complexity 3D knight");
    assert.ok(initData.suggested_plan.teams.some((t: { team_id: string }) => t.team_id === "armor_plates"));
    assert.ok(initData.suggested_plan.teams.some((t: { team_id: string }) => t.team_id === "undergarments_cloth"));
    assert.ok(!initData.suggested_plan.teams.some((t: { team_id: string }) => t.team_id === "rigging"));

    const swarmId = initData.swarm_id;

    // 5. Submit adapted worked example plan (with assisted model fields ignored in static mode -> warnings)
    const plan = structuredClone(MEDIEVAL_KNIGHT_EXAMPLE);
    plan.swarm_id = swarmId;
    const planCall = await client.callTool({ name: "swarm_plan", arguments: { plan } });
    const planData = JSON.parse((planCall.content as Array<{ text: string }>)[0].text);
    assert.equal(planData.ok, true);
    assert.equal(planData.team_count, 10);
    assert.ok(planData.total_specialists >= 25);

    // 6. Spawn all teams
    const spawnCall = await client.callTool({ name: "swarm_spawn_team", arguments: { swarm_id: swarmId } });
    const spawnData = JSON.parse((spawnCall.content as Array<{ text: string }>)[0].text);
    assert.equal(spawnData.spawned.length, 10);

    // 7. Dispatch a specialist task
    const dispCall = await client.callTool({
      name: "swarm_dispatch",
      arguments: {
        swarm_id: swarmId,
        team_id: "armor_plates",
        specialist_role: "helm_cuirass_modeler",
        task: {
          objective: "Define sallet helm and fluted cuirass geometry spec",
          output_spec: "JSON with parts[] and polycount",
          acceptance: ["Includes helm and cuirass", "Stays under 18k tris"],
        },
      },
    });
    const dispData = JSON.parse((dispCall.content as Array<{ text: string }>)[0].text);
    assert.equal(dispData.status, "awaiting_review");
    assert.equal(dispData.produced_by.alias, "specialist_default");

    // 8. Messaging rules enforcement
    // Specialist -> own lead allowed
    const okMsg = await client.callTool({
      name: "swarm_message",
      arguments: {
        swarm_id: swarmId,
        from: "armor_plates_helm_cuirass_modeler_1",
        to: "lead",
        body: "Helm spec ready for review",
      },
    });
    assert.ok(!okMsg.isError);

    // Specialist -> another specialist BLOCKED
    const badSpecMsg = await client.callTool({
      name: "swarm_message",
      arguments: {
        swarm_id: swarmId,
        from: "armor_plates_helm_cuirass_modeler_1",
        to: "texturing_uv_unwrapper_1",
        body: "Hey directly",
      },
    });
    assert.equal(badSpecMsg.isError, true);

    // Lead -> contract-paired lead ALLOWED (armor_plates <-> texturing via armor_to_texturing)
    const okContractMsg = await client.callTool({
      name: "swarm_message",
      arguments: {
        swarm_id: swarmId,
        from: "armor_plates_lead",
        to: "texturing_lead",
        body: "UV islands finalized",
      },
    });
    assert.ok(!okContractMsg.isError);

    // Lead -> non-contract-paired lead BLOCKED
    const badLeadMsg = await client.callTool({
      name: "swarm_message",
      arguments: {
        swarm_id: swarmId,
        from: "armor_plates_lead",
        to: "hair_and_fur_lead",
        body: "Unrelated ping",
      },
    });
    assert.equal(badLeadMsg.isError, true);

    // 9. Contract change request propose -> approve
    const propCall = await client.callTool({
      name: "swarm_contract_update",
      arguments: {
        swarm_id: swarmId,
        action: "propose",
        contract_id: "armor_to_texturing",
        proposed_by: "armor_plates",
        reason: "Add bevel edge thickness field",
        changes: { conventions: { max_resolution: "4k", padding_px: 24 } },
      },
    });
    const propData = JSON.parse((propCall.content as Array<{ text: string }>)[0].text);
    const appCall = await client.callTool({
      name: "swarm_contract_update",
      arguments: {
        swarm_id: swarmId,
        action: "approve",
        contract_id: "armor_to_texturing",
        request_id: propData.request.request_id,
      },
    });
    const appData = JSON.parse((appCall.content as Array<{ text: string }>)[0].text);
    assert.equal(appData.contract.version, 2);

    // 10. Review & accept task
    const revCall = await client.callTool({
      name: "swarm_review",
      arguments: {
        swarm_id: swarmId,
        task_id: dispData.task_id,
        verdict: "accept",
      },
    });
    const revData = JSON.parse((revCall.content as Array<{ text: string }>)[0].text);
    assert.equal(revData.task.status, "accepted");

    // 11a. Strict merge: a single accepted task cannot deliver the whole swarm.
    // Every required team must be complete and every gate must pass.
    const earlyMerge = await client.callTool({ name: "swarm_merge", arguments: { swarm_id: swarmId } });
    assert.equal(earlyMerge.isError, true, "merge must block while required teams are incomplete");

    // 11b. Complete every remaining required team (one accepted task each).
    for (const team of spawnData.spawned) {
      if (team.team_id === "armor_plates") continue; // already has an accepted task
      const role = team.specialists[0].role_id;
      const dCall = await client.callTool({
        name: "swarm_dispatch",
        arguments: {
          swarm_id: swarmId,
          team_id: team.team_id,
          specialist_role: role,
          task: {
            objective: `Deliver ${team.team_id} scope for the knight`,
            output_spec: "JSON deliverable",
            acceptance: ["Meets team mandate"],
          },
        },
      });
      const dData = JSON.parse((dCall.content as Array<{ text: string }>)[0].text);
      assert.equal(dData.status, "awaiting_review");
      const rCall = await client.callTool({
        name: "swarm_review",
        arguments: { swarm_id: swarmId, task_id: dData.task_id, verdict: "accept" },
      });
      const rData = JSON.parse((rCall.content as Array<{ text: string }>)[0].text);
      assert.equal(rData.task.status, "accepted");
    }

    // 11c. A failed mandatory gate still blocks delivery even with all work accepted.
    const failedGateMerge = await client.callTool({
      name: "swarm_merge",
      arguments: {
        swarm_id: swarmId,
        gate_results: [{ gate_id: "gate_concept_lock", passed: false, notes: "forced failure" }],
      },
    });
    assert.equal(failedGateMerge.isError, true, "a failed gate must block delivery");

    // 11d. Merge with all gates passing & read swarm://{id}/final resource.
    const mergeCall = await client.callTool({
      name: "swarm_merge",
      arguments: {
        result_mode: "summary",
        swarm_id: swarmId,
        gate_results: [
          { gate_id: "gate_concept_lock", passed: true },
          { gate_id: "gate_final_delivery", passed: true },
        ],
      },
    });
    assert.ok(!mergeCall.isError);
    const merged = JSON.parse((mergeCall.content as { text: string }[])[0].text);
    assert.equal(merged.has_final, true);
    assert.equal("team_deliverables" in merged, false);
    assert.equal(merged.final_uri, `swarm://${swarmId}/final`);
    const finalRead = await client.readResource({ uri: merged.final_uri });
    const finalData = JSON.parse((finalRead.contents[0] as { text: string }).text);
    assert.equal(finalData.status, "delivered");
    assert.equal(finalData.team_deliverables.length, 10);
    // Only accepted artifacts are merged; every merged artifact is non-null.
    for (const td of finalData.team_deliverables) {
      for (const a of td.artifacts) {
        assert.ok(a.deliverable !== null && a.deliverable !== undefined);
      }
    }

    // 12. Unknown domain triggers meta-prompt
    const customInit = await client.callTool({
      name: "swarm_init",
      arguments: {
        request: "Plan a boutique artisanal sourdough fermentation bakery opening",
        specialist_model: { provider: "mock", model: "mock-fast" },
        skip_validation_pings: true,
      },
    });
    const customData = JSON.parse((customInit.content as Array<{ text: string }>)[0].text);
    assert.equal(customData.classification.requires_meta_prompt, true);
    assert.ok(customData.meta_prompt.includes("real-world profession"));

    await client.close();
    await server.close();
  });
});
