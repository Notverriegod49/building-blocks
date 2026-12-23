/**
 * Independent offline regression matrix for the seven built-in role profiles.
 *
 * Scope (owned by the profile-validation round):
 *   1. Representative classification across all 7 profiles x S/M/L/XL tiers.
 *   2. Feasible staffing floors vs declared constraints (structural feasibility,
 *      suggested-plan compliance, deterministic staffing scaling).
 *   3. Generated plan validity through the coordinator and role routing.
 *   4. Layered role prompts (orchestrator / lead / specialist / meta / adapter).
 *   5. Custom profile registration, classification, planning and execution.
 *
 * Rules honored: public coordinator/registry/router/prompt APIs only, local
 * MockAdapter only (no network, no live providers), no implementation changes,
 * no weakened assertions. The intended guarantees are asserted directly; where
 * the current runtime violates them the test fails and the message names the
 * defect for the integration round.
 *
 * Grounding for the staffing guarantee: src/swarm/autonomy.ts planningRound()
 * builds the suggested plan via ProfileRegistry.buildSuggestedPlan, optionally
 * scales it with scalePlanStaffing, then calls submitPlan with
 * strict_staffing defaulting to TRUE (autonomy.ts:141). A profile's own
 * suggested plan must therefore satisfy its own min_staffing floors for a
 * representative brief, and those floors must be reachable from the profile's
 * templates under the default swarm limits.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createBuildingBlocksServer } from "../src/server.js";
import { MockAdapter } from "../src/adapters/mock.js";
import { createDefaultAdapterRegistry } from "../src/adapters/index.js";
import { ProfileRegistry } from "../src/profiles/registry.js";
import { BUILTIN_PROFILES } from "../src/profiles/builtins.js";
import { scalePlanStaffing } from "../src/profiles/staffing.js";
import { DEFAULT_LIMITS } from "../src/routing/router.js";
import {
  assembleOrchestratorPrompt,
  assembleTeamLeadPrompt,
  assembleSpecialistPrompt,
  buildUnknownDomainMetaPrompt,
  applyPromptAdapter,
} from "../src/prompts/assembler.js";
import type {
  Complexity,
  RoleProfile,
  SwarmPlan,
  SwarmConfig,
  PlannedTeam,
} from "../src/types.js";

const TIERS: Complexity[] = ["S", "M", "L", "XL"];
const MOCK_ALIAS = "specialist_default";

/** Natural briefs that should classify to each profile (optional-team triggers included). */
const REPRESENTATIVE: Record<string, string> = {
  code_change: "Refactor the parser module and fix its bugs",
  "3d_character":
    "Sculpt an advanced game-ready 3d character knight in armor with pbr texture, rig and animation",
  software_project:
    "Build a full-stack typescript web app with a rest api backend, react frontend and database",
  research_report:
    "Produce a comprehensive research report whitepaper with a literature survey, citations and fact-check",
  creative_writing:
    "Write a fantasy novel story with deep characters, plot, dialogue and worldbuilding",
  data_analysis:
    "Analyze a csv dataset with statistics, churn prediction, forecast and regression modeling",
  marketing_campaign:
    "Plan a multi-channel marketing campaign launch with seo, email, social media and paid ads",
  game_design:
    "Design an rpg game gdd with combat mechanics, quest narrative, boss and playtest balance",
};

/**
 * Briefs whose optional team is legitimately dropped per the profile scale_rule
 * (headless API, static model, descriptive EDA, abstract arcade). Used to prove
 * whether a tier's staffing floor is reachable at all for that subclass.
 */
const OPTIONAL_DROPPED: Record<string, string> = {
  // "Create" (not "Build") avoids the /ui/ substring leak in shouldIncludeOptionalTeam.
  software_project: "Create a headless rest api backend service with typescript and a database",
  // No armor/knight/rig wording, so neither the armor split nor rigging is triggered.
  "3d_character": "Sculpt a comprehensive full-scale 3d character bust statue, static display piece",
  data_analysis: "Produce a full-scale analytics report describing csv dataset metrics and statistics",
  game_design: "Design a comprehensive abstract arcade puzzle game with mechanics and balance",
};

/** A feasible tier per profile for the full execute->review->merge path. */
const E2E_TIER: Record<string, Complexity> = {
  code_change: "M",
  "3d_character": "L",
  software_project: "M",
  research_report: "M",
  creative_writing: "M",
  data_analysis: "M",
  marketing_campaign: "M",
  game_design: "L",
};

function makeCoordinator() {
  const { registry } = createDefaultAdapterRegistry();
  const mock = new MockAdapter("mock", async () => ({
    text: JSON.stringify({
      status: "complete",
      deliverable: { result: "ok" },
      assumptions: [],
      needs: [],
      self_check: { passed: true, notes: "mock-ok" },
    }),
    usage: { input_tokens: 100, output_tokens: 50 },
  }));
  registry.register(mock);
  const { coordinator } = createBuildingBlocksServer({ adapters: registry });
  return { coordinator, mock };
}

async function initFor(brief: string, complexity: Complexity | "auto", extra: Record<string, unknown> = {}) {
  const { coordinator, mock } = makeCoordinator();
  const init = await coordinator.initSwarm({
    request: brief,
    complexity,
    // Tag the offline mock with every profile model_hint tag at the lowest cost
    // tier so static model_hint routing resolves to it (not the unavailable host).
    models: {
      [MOCK_ALIAS]: {
        provider: "mock",
        model: "mock-fast",
        cost_tier: 0,
        tags: ["general", "reasoning", "code", "vision", "long_context"],
      },
    },
    model_bindings: {
      tiers: { orchestrator: MOCK_ALIAS, team_lead: MOCK_ALIAS, specialist: MOCK_ALIAS },
    },
    skip_validation_pings: true,
    ...extra,
  });
  return { coordinator, mock, init, sw: coordinator.getSwarm(init.swarm_id) };
}

function teamSpecialists(t: PlannedTeam): number {
  return t.specialists.reduce((acc, s) => acc + Math.max(0, s.count), 0);
}
function planSpecialists(plan: SwarmPlan): number {
  return plan.teams.reduce((acc, t) => acc + teamSpecialists(t), 0);
}
function availableTeams(p: RoleProfile): number {
  return p.team_templates.length + p.cross_cutting_teams.length;
}
function byId(id: string): RoleProfile {
  const p = BUILTIN_PROFILES.find((x) => x.profile_id === id);
  assert.ok(p, `built-in profile "${id}" must exist`);
  return p;
}

// ---------------------------------------------------------------------------
// 1. Classification matrix
// ---------------------------------------------------------------------------
describe("Profile matrix: representative classification (7 profiles x 4 tiers)", () => {
  const registry = new ProfileRegistry();
  for (const profile of BUILTIN_PROFILES) {
    for (const tier of TIERS) {
      it(`classifies "${profile.profile_id}" brief at ${tier}`, () => {
        const res = registry.classify(REPRESENTATIVE[profile.profile_id], undefined, tier);
        assert.equal(
          res.profile_id,
          profile.profile_id,
          `expected ${profile.profile_id}, got ${res.profile_id} (rationale: ${res.rationale})`
        );
        assert.equal(res.complexity, tier);
        assert.equal(res.requires_meta_prompt, false);
        assert.ok(res.confidence > 0, "matched profile must have positive confidence");
        assert.ok(res.matched_keywords.length > 0, "matched profile must report matched keywords");
        assert.equal(res.domain, profile.domain);
      });
    }
  }

  it("explicit profile_hint overrides keyword scoring with confidence 1.0", () => {
    const res = registry.classify("totally unrelated wording about gardening", "research_report", "M");
    assert.equal(res.profile_id, "research_report");
    assert.equal(res.confidence, 1.0);
    assert.equal(res.requires_meta_prompt, false);
  });

  it('profile_hint "custom" forces meta-prompt generation', () => {
    const res = registry.classify("Build a rest api backend", "custom", "L");
    assert.equal(res.profile_id, "custom");
    assert.equal(res.requires_meta_prompt, true);
    assert.equal(res.confidence, 0.5);
  });

  it("unknown profile_hint falls through to keyword matching", () => {
    const res = registry.classify(REPRESENTATIVE.software_project, "does_not_exist", "M");
    assert.equal(res.profile_id, "software_project");
    assert.equal(res.requires_meta_prompt, false);
  });

  it("unmatched request yields custom domain with meta-prompt and zero confidence", () => {
    const res = registry.classify("Repaint the garden fence and water the tomatoes", undefined, "auto");
    assert.equal(res.profile_id, "custom");
    assert.equal(res.requires_meta_prompt, true);
    assert.equal(res.confidence, 0);
    assert.deepEqual(res.matched_keywords, []);
  });

  it("keyword matching respects word boundaries (no substring false positives)", () => {
    // "rapid" contains "api" but must not match the software keyword on that basis alone.
    const res = registry.classify("The rapid cat sat", undefined, "auto");
    assert.equal(res.profile_id, "custom", `"rapid" must not match keyword "api": ${res.rationale}`);
  });

  it("auto complexity estimation honors XL / L / S / M signals", () => {
    assert.equal(registry.classify("An enterprise full-scale novel trilogy", undefined, "auto").complexity, "XL");
    assert.equal(
      registry.classify("An advanced scalable end-to-end rest api service", undefined, "auto").complexity,
      "L"
    );
    assert.equal(registry.classify("A quick simple sketch", undefined, "auto").complexity, "S");
    assert.equal(registry.classify("Write a story", undefined, "auto").complexity, "M");
  });

  it("deliverable type inference is domain-appropriate", () => {
    assert.equal(registry.classify(REPRESENTATIVE["3d_character"], undefined, "M").deliverable_type, "3d_asset_package");
    assert.equal(registry.classify(REPRESENTATIVE.software_project, undefined, "M").deliverable_type, "software_system");
    assert.equal(registry.classify(REPRESENTATIVE.research_report, undefined, "M").deliverable_type, "research_report");
    // Clean creative brief (no "character" substring) to isolate the happy path.
    assert.equal(
      registry.classify("Write a fantasy novel story with plot, dialogue and worldbuilding", undefined, "M").deliverable_type,
      "manuscript"
    );
  });

  it("DEFECT: deliverable_type mislabels a novel brief containing 'characters' as a 3d asset", () => {
    // inferDeliverableType checks includes("character") before the manuscript
    // branch, so the creative keyword "characters" collides with the 3d branch.
    const res = registry.classify(REPRESENTATIVE.creative_writing, undefined, "M");
    assert.equal(res.profile_id, "creative_writing", "profile classification itself is correct");
    assert.equal(
      res.deliverable_type,
      "manuscript",
      `DEFECT: a creative-writing brief was labeled deliverable_type="${res.deliverable_type}" because includes("character") matches "characters".`
    );
  });

  it("DEFECT: optional-team inclusion leaks on substrings ('ui' inside 'build')", () => {
    // shouldIncludeOptionalTeam uses unbounded regexes; /ui/ matches "build",
    // forcing the frontend team into a purely headless API brief.
    const registry2 = new ProfileRegistry();
    const profile = byId("software_project");
    const plan = registry2.buildSuggestedPlan(
      "sw_headless",
      profile,
      "Build a headless rest api backend service with typescript and a database",
      "M",
      DEFAULT_LIMITS.max_teams,
      DEFAULT_LIMITS.max_specialists_per_team
    );
    assert.ok(
      !plan.teams.some((t) => t.team_id === "frontend"),
      'DEFECT: a headless API brief phrased with "Build" force-includes frontend because /ui/ matches "build". Optional-team triggers need word boundaries.'
    );
  });
});

// ---------------------------------------------------------------------------
// 2. Staffing floors vs declared constraints
// ---------------------------------------------------------------------------
describe("Profile matrix: staffing floor feasibility (structural)", () => {
  for (const profile of BUILTIN_PROFILES) {
    for (const tier of TIERS) {
      it(`${profile.profile_id} ${tier} floor is reachable from its templates under default limits`, () => {
        const floor = profile.min_staffing?.[tier];
        assert.ok(floor, `${profile.profile_id} must declare a ${tier} staffing floor`);
        const teams = availableTeams(profile);
        assert.ok(
          floor.min_teams <= teams,
          `DEFECT: ${profile.profile_id} ${tier} requires min_teams=${floor.min_teams} but the profile only defines ${teams} team(s) (templates + cross-cutting). The floor can never be satisfied.`
        );
        assert.ok(
          floor.min_teams <= DEFAULT_LIMITS.max_teams,
          `${profile.profile_id} ${tier} min_teams exceeds default max_teams`
        );
        const capacity = DEFAULT_LIMITS.max_teams * DEFAULT_LIMITS.max_specialists_per_team;
        assert.ok(
          floor.min_specialists <= capacity,
          `${profile.profile_id} ${tier} min_specialists=${floor.min_specialists} exceeds default capacity ${capacity}`
        );
        assert.ok(
          floor.min_specialists <= teams * DEFAULT_LIMITS.max_specialists_per_team,
          `${profile.profile_id} ${tier} min_specialists exceeds what its ${teams} teams can hold at the per-team cap`
        );
      });
    }
  }
});

describe("Profile matrix: suggested plan respects hard limits (7 x 4)", () => {
  const registry = new ProfileRegistry();
  for (const profile of BUILTIN_PROFILES) {
    for (const tier of TIERS) {
      it(`${profile.profile_id} ${tier} suggested plan obeys max_teams / per-team cap / non-empty teams`, () => {
        const plan = registry.buildSuggestedPlan(
          "sw_test",
          profile,
          REPRESENTATIVE[profile.profile_id],
          tier,
          DEFAULT_LIMITS.max_teams,
          DEFAULT_LIMITS.max_specialists_per_team
        );
        assert.ok(plan.teams.length > 0, "plan must contain teams");
        assert.ok(
          plan.teams.length <= DEFAULT_LIMITS.max_teams,
          `plan has ${plan.teams.length} teams > max_teams ${DEFAULT_LIMITS.max_teams}`
        );
        const ids = new Set<string>();
        for (const t of plan.teams) {
          assert.ok(!ids.has(t.team_id), `duplicate team_id ${t.team_id}`);
          ids.add(t.team_id);
          const count = teamSpecialists(t);
          assert.ok(count >= 1, `team ${t.team_id} must have >=1 specialist`);
          assert.ok(
            count <= DEFAULT_LIMITS.max_specialists_per_team,
            `team ${t.team_id} has ${count} specialists > cap ${DEFAULT_LIMITS.max_specialists_per_team}`
          );
          for (const s of t.specialists) {
            assert.ok(s.count >= 1, `group ${s.role_id} in ${t.team_id} must have count>=1`);
          }
        }
        // integration_order covers exactly the active teams
        assert.deepEqual(
          [...plan.integration_order].sort(),
          [...ids].sort(),
          "integration_order must cover all active teams exactly once"
        );
        // contracts reference only active teams
        for (const c of plan.contracts) {
          assert.ok(ids.has(c.from_team), `contract ${c.contract_id} references unknown from_team ${c.from_team}`);
          assert.ok(ids.has(c.to_team), `contract ${c.contract_id} references unknown to_team ${c.to_team}`);
        }
        // gates carried through from the profile
        assert.deepEqual(
          plan.gates.map((g) => g.gate_id).sort(),
          profile.acceptance_gates.map((g) => g.gate_id).sort()
        );
      });
    }
  }
});

describe("Profile matrix: suggested plan satisfies its own strict staffing floor (7 x 4)", () => {
  for (const profile of BUILTIN_PROFILES) {
    for (const tier of TIERS) {
      it(`${profile.profile_id} ${tier} representative suggested plan passes submitPlan(strict_staffing)`, async () => {
        const { coordinator, init } = await initFor(REPRESENTATIVE[profile.profile_id], tier);
        assert.ok(init.suggested_plan, "representative brief must produce a suggested plan");
        const plan = init.suggested_plan;
        const floor = profile.min_staffing![tier];
        const effectiveMinTeams = Math.min(floor.min_teams, init.limits.max_teams);
        const specialists = planSpecialists(plan);
        assert.ok(
          plan.teams.length >= effectiveMinTeams,
          `DEFECT: ${profile.profile_id} ${tier} suggested plan has ${plan.teams.length} teams < floor ${effectiveMinTeams}. approve_suggested + strict_staffing (autonomy default) would reject the profile's own plan.`
        );
        assert.ok(
          specialists >= floor.min_specialists,
          `DEFECT: ${profile.profile_id} ${tier} suggested plan has ${specialists} specialists < floor ${floor.min_specialists}.`
        );
        // The real coordinator path must accept it strictly (no throw).
        coordinator.submitPlan(plan, { strict_staffing: true });
      });
    }
  }
});

describe("Profile matrix: floors remain reachable when optional teams are legitimately dropped", () => {
  const cases: Array<{ id: string; tier: Complexity }> = [
    { id: "software_project", tier: "L" },
    { id: "software_project", tier: "XL" },
    { id: "3d_character", tier: "XL" },
    { id: "data_analysis", tier: "M" },
    { id: "data_analysis", tier: "XL" },
    { id: "game_design", tier: "M" },
  ];
  for (const { id, tier } of cases) {
    it(`${id} ${tier} floor is satisfiable for a brief that drops the optional team`, async () => {
      const profile = byId(id);
      const { init } = await initFor(OPTIONAL_DROPPED[id], tier);
      assert.ok(init.suggested_plan);
      const plan = init.suggested_plan;
      const floor = profile.min_staffing![tier];
      const effectiveMinTeams = Math.min(floor.min_teams, init.limits.max_teams);
      assert.ok(
        plan.teams.length >= effectiveMinTeams,
        `DEFECT: ${id} ${tier} floor min_teams=${floor.min_teams} is unreachable when the optional team is dropped per scale_rule (plan has ${plan.teams.length} teams). Brief: "${OPTIONAL_DROPPED[id]}"`
      );
      assert.ok(
        planSpecialists(plan) >= floor.min_specialists,
        `DEFECT: ${id} ${tier} floor min_specialists=${floor.min_specialists} unreachable for this brief (plan has ${planSpecialists(plan)}).`
      );
    });
  }
});

describe("Profile matrix: deterministic staffing scaling (scalePlanStaffing)", () => {
  const registry = new ProfileRegistry();
  const basePlan = () =>
    registry.buildSuggestedPlan(
      "sw_scale",
      byId("software_project"),
      REPRESENTATIVE.software_project,
      "M",
      DEFAULT_LIMITS.max_teams,
      DEFAULT_LIMITS.max_specialists_per_team
    );

  it("grows specialists up to the per-team cap and never exceeds it", () => {
    const plan = basePlan();
    const { plan: scaled, notes } = scalePlanStaffing(
      plan,
      { target_specialists: 1000 },
      DEFAULT_LIMITS
    );
    const maxPossible = scaled.teams.length * DEFAULT_LIMITS.max_specialists_per_team;
    assert.equal(planSpecialists(scaled), maxPossible, "should grow to the capacity ceiling");
    for (const t of scaled.teams) {
      assert.ok(teamSpecialists(t) <= DEFAULT_LIMITS.max_specialists_per_team);
    }
    assert.ok(notes.length > 0);
  });

  it("reduces specialists toward target but keeps at least 1 per role group", () => {
    const plan = basePlan();
    const before = planSpecialists(plan);
    const { plan: scaled } = scalePlanStaffing(plan, { target_specialists: 1 }, DEFAULT_LIMITS);
    const after = planSpecialists(scaled);
    assert.ok(after <= before, "scaling down must not increase staffing");
    for (const t of scaled.teams) {
      for (const s of t.specialists) {
        assert.ok(s.count >= 1, `group ${s.role_id} dropped below 1`);
      }
    }
    const groups = scaled.teams.reduce((acc, t) => acc + t.specialists.length, 0);
    assert.ok(after >= groups, "cannot go below one specialist per role group");
  });

  it("trims teams to target while preserving cross-cutting QA/review teams", () => {
    const plan = basePlan();
    const { plan: scaled } = scalePlanStaffing(plan, { target_teams: 2 }, DEFAULT_LIMITS);
    assert.ok(scaled.teams.length <= 2);
    const ids = scaled.teams.map((t) => t.team_id);
    assert.ok(ids.includes("testing_qa"), "QA team must survive trimming");
    assert.ok(ids.includes("review"), "review team must survive trimming");
    // contracts and integration_order pruned to active teams
    const active = new Set(ids);
    for (const c of scaled.contracts) {
      assert.ok(active.has(c.from_team) && active.has(c.to_team));
    }
    for (const id of scaled.integration_order) assert.ok(active.has(id));
  });

  it("caps target_teams at max_teams and records a note", () => {
    const plan = basePlan();
    const limits = { ...DEFAULT_LIMITS, max_teams: 3 };
    const { plan: scaled, notes } = scalePlanStaffing(plan, { target_teams: 50 }, limits);
    assert.ok(scaled.teams.length <= 3);
    assert.ok(notes.some((n) => /capped to max_teams/.test(n)));
  });
});

describe("Profile matrix: declared constraints adapt the plan within hard limits", () => {
  it("3d_character S merges body teams and trims to a small max_teams while keeping QA", () => {
    const registry = new ProfileRegistry();
    const plan = registry.buildSuggestedPlan(
      "sw_small",
      byId("3d_character"),
      "A quick simple 3d character sketch",
      "S",
      6,
      DEFAULT_LIMITS.max_specialists_per_team
    );
    assert.ok(plan.teams.length <= 6, `plan must respect max_teams=6 (got ${plan.teams.length})`);
    assert.ok(plan.teams.some((t) => t.team_id === "qa_integration"), "QA must be preserved");
    assert.ok(
      (plan.adaptation_notes ?? []).some((n) => /Merged|Trimmed/.test(n)),
      "adaptation notes must record the merge/trim"
    );
    for (const t of plan.teams) {
      assert.ok(teamSpecialists(t) <= DEFAULT_LIMITS.max_specialists_per_team);
      assert.ok(teamSpecialists(t) >= 1);
    }
  });

  it("must_exclude_teams removes a team and must_include_teams forces an optional team", () => {
    const registry = new ProfileRegistry();
    const profile = byId("software_project");
    const plan = registry.buildSuggestedPlan(
      "sw_constraints",
      profile,
      "Build a rest api backend service",
      "M",
      DEFAULT_LIMITS.max_teams,
      DEFAULT_LIMITS.max_specialists_per_team,
      ["frontend"],
      ["docs_dx"]
    );
    const ids = plan.teams.map((t) => t.team_id);
    assert.ok(ids.includes("frontend"), "must_include must force the optional frontend team");
    assert.ok(!ids.includes("docs_dx"), "must_exclude must drop docs_dx");
  });
});

// ---------------------------------------------------------------------------
// 3. Generated plan validity through coordinator + role routing
// ---------------------------------------------------------------------------
describe("Profile matrix: coordinator accepts, spawns and routes every profile plan (7 x 4)", () => {
  for (const profile of BUILTIN_PROFILES) {
    for (const tier of TIERS) {
      it(`${profile.profile_id} ${tier}: submit -> spawn yields leads/specialists bound to the mock model`, async () => {
        const { coordinator, init, sw } = await initFor(REPRESENTATIVE[profile.profile_id], tier);
        assert.ok(init.suggested_plan);
        // Non-strict here: this case validates plan structure/routing, not floors.
        const submitted = coordinator.submitPlan(init.suggested_plan, { strict_staffing: false });
        assert.equal(submitted.phase, "CONTRACT");
        assert.ok(submitted.team_count > 0);
        const spawn = coordinator.spawnTeam(init.swarm_id);
        assert.equal(spawn.spawned.length, submitted.team_count);
        for (const team of spawn.spawned) {
          assert.equal(team.lead.resolved_alias, MOCK_ALIAS, `lead of ${team.team_id} must route to mock`);
          assert.ok(team.specialists.length >= 1);
          for (const s of team.specialists) {
            assert.equal(s.resolved_alias, MOCK_ALIAS, `specialist ${s.agent_id} must route to mock`);
          }
          assert.ok(team.lead_prompt.includes(team.lead.title), "lead prompt must name the lead title");
        }
        // Every spawned specialist carries a role persona/title from the profile template.
        for (const t of Object.values(sw.teams)) {
          assert.ok(t.lead, `team ${t.team_id} must have a lead`);
          for (const s of t.specialists) {
            assert.ok(s.title && s.title.length > 0, `specialist ${s.agent_id} needs a title`);
            assert.ok(s.persona && s.persona.length > 0, `specialist ${s.agent_id} needs a persona`);
          }
        }
      });
    }
  }
});

describe("Profile matrix: full execute -> review -> merge per profile (offline mock)", () => {
  for (const profile of BUILTIN_PROFILES) {
    const tier = E2E_TIER[profile.profile_id];
    it(`${profile.profile_id} (${tier}) delivers after one accepted task per team`, async () => {
      const { coordinator, mock, init, sw } = await initFor(REPRESENTATIVE[profile.profile_id], tier);
      assert.ok(init.suggested_plan);
      coordinator.submitPlan(init.suggested_plan, { strict_staffing: true });
      coordinator.spawnTeam(init.swarm_id);

      const teams = Object.values(sw.teams);
      for (const t of teams) {
        const agent = t.specialists[0];
        const task = await coordinator.dispatchTask({
          swarm_id: init.swarm_id,
          team_id: t.team_id,
          agent_id: agent.agent_id,
          specialist_role: agent.role_id,
          task: {
            objective: `Produce ${t.produces[0] ?? t.team_id} for ${t.team_id}`,
            output_spec: "JSON envelope",
            acceptance: ["Deliverable present"],
          },
        });
        assert.equal(
          task.status,
          "awaiting_review",
          `task for ${t.team_id} must execute to awaiting_review (status=${task.status}, error=${JSON.stringify(task.error ?? null)})`
        );
        assert.equal(task.resolved_alias, MOCK_ALIAS);
        assert.ok(task.prompt_used?.includes(agent.title), "specialist prompt must include the role title");
        await coordinator.reviewTask({ swarm_id: init.swarm_id, task_id: task.task_id, verdict: "accept" });
      }

      const gates = sw.blackboard.plan!.gates.map((g) => ({ gate_id: g.gate_id, passed: true }));
      const final = coordinator.mergeSwarm({ swarm_id: init.swarm_id, gate_results: gates });
      assert.equal(final.status, "delivered");
      assert.equal(final.team_deliverables.length, teams.length);
      assert.ok(mock.calls.length >= teams.length, "each team must make at least one provider call");
      assert.ok(final.models_used[MOCK_ALIAS], "final usage must record the mock model");
      const artifacts = final.team_deliverables.flatMap((td) => td.artifacts);
      assert.ok(artifacts.length >= teams.length);
      for (const a of artifacts) {
        assert.equal(sw.tasks[a.task_id].status, "accepted", "merged artifacts must come from accepted tasks");
      }
    });
  }
});

describe("Profile matrix: role routing precedence and profile model_hint", () => {
  it("resolve honors task override > role > team > tier default", async () => {
    const { coordinator, init } = await initFor(REPRESENTATIVE.software_project, "M", {
      models: {
        [MOCK_ALIAS]: { provider: "mock", model: "mock-fast" },
        role_model: { provider: "mock", model: "mock-role" },
        team_model: { provider: "mock", model: "mock-team" },
        override_model: { provider: "mock", model: "mock-override" },
      },
      model_bindings: {
        tiers: { orchestrator: MOCK_ALIAS, team_lead: MOCK_ALIAS, specialist: MOCK_ALIAS },
        roles: { api_designer: "role_model" },
        teams: { architecture: { specialist: "team_model" } },
      },
    });
    const config: SwarmConfig = coordinator.getSwarm(init.swarm_id).config;
    const router = coordinator.router;
    const agent = { tier: "specialist" as const, team_id: "architecture", role_id: "api_designer" };

    assert.equal(router.resolve(config, agent, "override_model").selected, "override_model");
    assert.equal(router.resolve(config, agent).selected, "role_model");
    assert.equal(
      router.resolve(config, { tier: "specialist", team_id: "architecture", role_id: "system_designer" }).selected,
      "team_model"
    );
    assert.equal(
      router.resolve(config, { tier: "specialist", team_id: "backend", role_id: "endpoint_implementer" }).selected,
      MOCK_ALIAS
    );
    assert.equal(router.resolve(config, { tier: "team_lead", team_id: "architecture" }).selected, MOCK_ALIAS);
  });

  it("static mode routes an unbound specialist by profile model_hint to the cheapest tagged model", async () => {
    const { coordinator, init } = await initFor(REPRESENTATIVE.software_project, "M", {
      models: {
        [MOCK_ALIAS]: { provider: "mock", model: "mock-fast", tags: ["general"] },
        cheap_code: { provider: "mock", model: "mock-cheap", tags: ["code"], cost_tier: 1 },
        pricey_code: { provider: "mock", model: "mock-pricey", tags: ["code"], cost_tier: 3 },
      },
    });
    const config = coordinator.getSwarm(init.swarm_id).config;
    const res = coordinator.router.resolve(config, {
      tier: "specialist",
      team_id: "backend",
      role_id: "endpoint_implementer",
      model_hint: "code",
    });
    assert.equal(res.selected, "cheap_code", "model_hint must pick the cheapest code-tagged model");
    assert.ok(/model_hint/.test(res.reason));
  });

  it("spawned specialists reflect role bindings in resolved_alias", async () => {
    const { coordinator, init, sw } = await initFor(REPRESENTATIVE.software_project, "M", {
      models: {
        [MOCK_ALIAS]: { provider: "mock", model: "mock-fast" },
        role_model: { provider: "mock", model: "mock-role" },
      },
      model_bindings: {
        tiers: { orchestrator: MOCK_ALIAS, team_lead: MOCK_ALIAS, specialist: MOCK_ALIAS },
        roles: { api_designer: "role_model" },
      },
    });
    coordinator.submitPlan(init.suggested_plan!);
    coordinator.spawnTeam(init.swarm_id);
    const arch = sw.teams["architecture"];
    const apiDesigner = arch.specialists.find((s) => s.role_id === "api_designer");
    assert.ok(apiDesigner);
    assert.equal(apiDesigner.resolved_alias, "role_model");
  });
});

describe("Profile matrix: preview alias must match the executed alias (host-hint divergence)", () => {
  it("DEFECT: a bound capable specialist model is bypassed when model_hint matches the unavailable host", async () => {
    // Untagged mock bound to every tier; the default host model carries
    // general/reasoning tags. A reasoning-hint specialist previews as the mock
    // (safeResolvePreview fallback) but execution resolves the hint to host,
    // which has no sampling offline, and the task fails with no tier fallback.
    const { registry } = createDefaultAdapterRegistry();
    const mock = new MockAdapter("mock");
    registry.register(mock);
    const { coordinator } = createBuildingBlocksServer({ adapters: registry });
    const init = await coordinator.initSwarm({
      request: REPRESENTATIVE.software_project,
      complexity: "M",
      models: { [MOCK_ALIAS]: { provider: "mock", model: "mock-fast" } },
      model_bindings: { tiers: { orchestrator: MOCK_ALIAS, team_lead: MOCK_ALIAS, specialist: MOCK_ALIAS } },
      skip_validation_pings: true,
    });
    coordinator.submitPlan(init.suggested_plan!);
    coordinator.spawnTeam(init.swarm_id);
    const sw = coordinator.getSwarm(init.swarm_id);
    const arch = sw.teams["architecture"];
    const designer = arch.specialists.find((s) => s.role_id === "system_designer")!;
    assert.equal(designer.model_hint, "reasoning");
    assert.equal(designer.resolved_alias, MOCK_ALIAS, "preview reports the bound mock alias");
    const task = await coordinator.dispatchTask({
      swarm_id: init.swarm_id,
      team_id: "architecture",
      agent_id: designer.agent_id,
      specialist_role: designer.role_id,
      task: { objective: "Design module boundaries", output_spec: "architecture_spec JSON", acceptance: ["Boundaries defined"] },
    });
    assert.equal(
      task.status,
      "awaiting_review",
      `DEFECT: preview resolved_alias="${designer.resolved_alias}" but execution failed (status=${task.status}, error=${JSON.stringify(task.error ?? null)}). model_hint routed to the unavailable host with no fallback to the bound, capable specialist tier model.`
    );
  });
});

// ---------------------------------------------------------------------------
// 4. Role prompts
// ---------------------------------------------------------------------------
describe("Profile matrix: layered role prompts", () => {
  it("orchestrator prompt embeds profile identity, mission, limits and specialist alias", () => {
    const profile = byId("research_report");
    const prompt = assembleOrchestratorPrompt({
      profile,
      domain: profile.domain,
      userRequest: "Investigate X",
      limits: DEFAULT_LIMITS,
      specialistModelAlias: MOCK_ALIAS,
    });
    assert.ok(prompt.includes(profile.orchestrator_title));
    assert.ok(prompt.includes(profile.orchestrator_persona));
    assert.ok(prompt.includes(profile.description));
    assert.ok(prompt.includes("Investigate X"));
    assert.ok(prompt.includes(`Max teams: ${DEFAULT_LIMITS.max_teams}`));
    assert.ok(prompt.includes(`alias "${MOCK_ALIAS}"`));
    assert.ok(prompt.includes("[L0] IDENTITY"));
  });

  it("assisted orchestrator prompt includes the model catalog and assignment guidance", () => {
    const profile = byId("software_project");
    const prompt = assembleOrchestratorPrompt({
      profile,
      domain: profile.domain,
      userRequest: "Build Y",
      limits: DEFAULT_LIMITS,
      specialistModelAlias: MOCK_ALIAS,
      assistedMode: true,
      modelCatalog: "- cheap: provider=mock, model=m, cost_tier=1",
    });
    assert.ok(prompt.includes("MODEL ASSIGNMENT (ASSISTED MODE)"));
    assert.ok(prompt.includes("cheap: provider=mock"));
  });

  it("team lead prompt embeds mandate, ownership boundaries, roster and contracts", async () => {
    const { coordinator, init, sw } = await initFor(REPRESENTATIVE.software_project, "M");
    coordinator.submitPlan(init.suggested_plan!);
    coordinator.spawnTeam(init.swarm_id);
    const team = sw.teams["backend"];
    const leadPrompt = team.lead!.system_prompt;
    assert.ok(leadPrompt.includes(team.lead_title));
    assert.ok(leadPrompt.includes(team.mandate));
    assert.ok(leadPrompt.includes("You own:"));
    assert.ok(leadPrompt.includes("You must not modify:"));
    assert.ok(leadPrompt.includes("YOUR SPECIALISTS"));
    for (const s of team.specialists) {
      assert.ok(leadPrompt.includes(s.agent_id), `roster must list ${s.agent_id}`);
    }
    assert.ok(leadPrompt.includes(`max ${DEFAULT_LIMITS.max_review_rounds} rounds`));
  });

  it("specialist prompt embeds role, scope guard, conventions, output spec and acceptance", async () => {
    const { coordinator, init, sw } = await initFor(REPRESENTATIVE["3d_character"], "M");
    coordinator.submitPlan(init.suggested_plan!);
    coordinator.spawnTeam(init.swarm_id);
    const team = sw.teams["concept"];
    const agent = team.specialists[0];
    const task = await coordinator.dispatchTask({
      swarm_id: init.swarm_id,
      team_id: team.team_id,
      agent_id: agent.agent_id,
      specialist_role: agent.role_id,
      task: {
        objective: "Define the silhouette breakdown",
        output_spec: "silhouette_spec JSON",
        acceptance: ["Primary read defined", "Secondary read defined"],
        constraints: ["Use cm units"],
      },
    });
    const prompt = task.prompt_used!;
    assert.ok(prompt.includes(agent.title));
    assert.ok(prompt.includes(agent.role_id));
    assert.ok(prompt.includes(agent.persona));
    assert.ok(prompt.includes("Do only this task"));
    assert.ok(prompt.includes("Do not touch:"));
    assert.ok(prompt.includes("silhouette_spec JSON"));
    assert.ok(prompt.includes("Primary read defined"));
    assert.ok(prompt.includes("Use cm units"));
    assert.ok(prompt.includes("strict JSON envelope"));
  });

  it("specialist prompt truncates the mission one-liner to 220 chars", () => {
    const longMission = "word ".repeat(200);
    const agent = {
      agent_id: "a1",
      tier: "specialist" as const,
      role_id: "r",
      title: "T",
      persona: "P",
      skills: [],
      tool_allowlist: [],
      system_prompt: "",
      status: "idle" as const,
    };
    const { system } = assembleSpecialistPrompt({
      agent,
      teamName: "Team",
      missionOneLiner: longMission,
      task: { objective: "o", output_spec: "spec", acceptance: [] },
      conventions: {},
      outOfScope: [],
    });
    const contextLine = system.split("\n").find((l) => l.startsWith("word")) ?? "";
    assert.ok(contextLine.length <= 220, `mission line must be <=220 chars (got ${contextLine.length})`);
  });

  it("unknown-domain meta-prompt references profile registration and the request", () => {
    const mp = buildUnknownDomainMetaPrompt("Restore a vintage clock");
    assert.ok(mp.includes("Restore a vintage clock"));
    assert.ok(mp.includes("swarm_register_profile"));
    assert.ok(mp.includes("RoleProfile"));
  });

  it("prompt adapter prepends and appends system text", () => {
    const out = applyPromptAdapter("BASE", { prepend_system: "PRE", append_system: "POST" });
    assert.ok(out.startsWith("PRE"));
    assert.ok(out.endsWith("POST"));
    assert.ok(out.includes("BASE"));
    assert.equal(applyPromptAdapter("BASE", undefined), "BASE");
  });
});

// ---------------------------------------------------------------------------
// 5. Custom profile behavior
// ---------------------------------------------------------------------------
describe("Profile matrix: custom profile registration & validation", () => {
  const minimal: RoleProfile = {
    profile_id: "clock_repair",
    domain: "Horology & Clock Repair",
    description: "Restoration of mechanical clocks.",
    keywords: ["clock", "horology", "mainspring"],
    orchestrator_title: "Master Horologist",
    orchestrator_persona: "Owns restoration fidelity and mechanism safety.",
    team_templates: [
      {
        team_id: "diagnosis",
        name: "Diagnosis",
        lead_title: "Diagnostic Lead",
        lead_persona: "Identifies faults.",
        mandate: "Assess the movement and document faults.",
        specialists: [
          {
            role_id: "movement_analyst",
            title: "Movement Analyst",
            persona: "Inspects gear trains.",
            skills: ["gear trains"],
            typical_tasks: ["Inspect movement"],
            outputs: ["fault_report"],
            default_count: 1,
          },
        ],
        produces: ["fault_report"],
        consumes: ["brief"],
        optional: false,
        scale_rule: "1 specialist on all sizes.",
      },
    ],
    cross_cutting_teams: [],
    integration_order: [],
    acceptance_gates: [],
  };

  it("register fills defaults and marks the profile non-builtin", () => {
    const registry = new ProfileRegistry();
    const { replaced, profile } = registry.register(structuredClone(minimal));
    assert.equal(replaced, false);
    assert.equal(profile.builtin, false);
    assert.deepEqual(profile.cross_cutting_teams, []);
    assert.deepEqual(profile.acceptance_gates, []);
    assert.ok(profile.keywords.length > 0);
    assert.deepEqual(profile.integration_order, ["diagnosis"]);
  });

  it("register rejects invalid ids and missing required fields", () => {
    const registry = new ProfileRegistry();
    assert.throws(() => registry.register({ ...structuredClone(minimal), profile_id: "bad id!" }), /Invalid profile_id/);
    assert.throws(() => registry.register({ ...structuredClone(minimal), domain: "" }), /domain and orchestrator_title/);
    assert.throws(() => registry.register({ ...structuredClone(minimal), team_templates: [] }), /at least one entry/);
  });

  it("register replaces an existing id and reports replaced=true", () => {
    const registry = new ProfileRegistry();
    registry.register(structuredClone(minimal));
    const { replaced } = registry.register({ ...structuredClone(minimal), domain: "Updated" });
    assert.equal(replaced, true);
    assert.equal(registry.get("clock_repair")!.domain, "Updated");
  });

  it("registry returns defensive clones (mutation does not leak)", () => {
    const registry = new ProfileRegistry();
    const listed = registry.list();
    listed[0].domain = "MUTATED";
    const fetched = registry.get(listed[0].profile_id)!;
    assert.notEqual(fetched.domain, "MUTATED");
    fetched.team_templates.length = 0;
    assert.ok(registry.get(fetched.profile_id)!.team_templates.length > 0);
  });

  it("a registered custom profile is classifiable by keyword and by hint", () => {
    const registry = new ProfileRegistry();
    registry.register(structuredClone(minimal));
    const byKeyword = registry.classify("Repair the clock mainspring", undefined, "M");
    assert.equal(byKeyword.profile_id, "clock_repair");
    assert.equal(byKeyword.requires_meta_prompt, false);
    const byHint = registry.classify("anything", "clock_repair", "S");
    assert.equal(byHint.profile_id, "clock_repair");
    assert.equal(byHint.confidence, 1.0);
  });

  it("buildSuggestedPlan works for a custom profile (teams, contracts, gates)", () => {
    const registry = new ProfileRegistry();
    registry.register(structuredClone(minimal));
    const profile = registry.get("clock_repair")!;
    const plan = registry.buildSuggestedPlan("sw_custom", profile, "Repair the clock", "M", 12, 8);
    assert.equal(plan.profile_id, "clock_repair");
    assert.ok(plan.teams.some((t) => t.team_id === "diagnosis"));
    assert.deepEqual(plan.integration_order, ["diagnosis"]);
  });
});

describe("Profile matrix: custom domain init -> register -> execute (offline mock)", () => {
  it("unmatched request exposes a meta-prompt and no suggested plan", async () => {
    const { init } = await initFor("Repaint the garden fence and water the tomatoes", "auto");
    assert.equal(init.classification.requires_meta_prompt, true);
    assert.ok(init.meta_prompt && init.meta_prompt.length > 0);
    assert.equal(init.suggested_plan, undefined);
  });

  it("a registered custom profile runs end-to-end through the coordinator", async () => {
    const { coordinator, mock, init } = await initFor("Repair the clock mainspring", "auto", {
      profile_hint: "custom",
    });
    assert.equal(init.classification.requires_meta_prompt, true);

    const custom: RoleProfile = {
      profile_id: "clock_repair",
      domain: "Horology & Clock Repair",
      description: "Restoration of mechanical clocks.",
      keywords: ["clock", "mainspring"],
      orchestrator_title: "Master Horologist",
      orchestrator_persona: "Owns restoration fidelity.",
      team_templates: [
        {
          team_id: "diagnosis",
          name: "Diagnosis",
          lead_title: "Diagnostic Lead",
          lead_persona: "Identifies faults.",
          mandate: "Assess the movement and document faults.",
          specialists: [
            {
              role_id: "movement_analyst",
              title: "Movement Analyst",
              persona: "Inspects gear trains.",
              skills: ["gear trains"],
              typical_tasks: ["Inspect movement"],
              outputs: ["fault_report"],
              default_count: 1,
            },
          ],
          produces: ["fault_report"],
          consumes: ["brief"],
          optional: false,
          scale_rule: "1 specialist.",
        },
      ],
      cross_cutting_teams: [],
      integration_order: ["diagnosis"],
      acceptance_gates: [{ gate_id: "gate_restoration", owner: "orchestrator", criteria: ["Movement safe"] }],
    };
    coordinator.profiles.register(custom);

    // Re-classify now that the custom profile exists.
    const classification = coordinator.profiles.classify("Repair the clock mainspring", "clock_repair", "M");
    assert.equal(classification.profile_id, "clock_repair");
    const profile = coordinator.profiles.get("clock_repair")!;
    const plan = coordinator.profiles.buildSuggestedPlan(init.swarm_id, profile, "Repair the clock mainspring", "M", 12, 8);
    coordinator.submitPlan(plan, { strict_staffing: true });
    coordinator.spawnTeam(init.swarm_id);
    const sw = coordinator.getSwarm(init.swarm_id);
    const team = sw.teams["diagnosis"];
    const agent = team.specialists[0];
    const task = await coordinator.dispatchTask({
      swarm_id: init.swarm_id,
      team_id: "diagnosis",
      agent_id: agent.agent_id,
      specialist_role: agent.role_id,
      task: { objective: "Inspect the movement", output_spec: "fault_report JSON", acceptance: ["Faults listed"] },
    });
    assert.equal(task.status, "awaiting_review");
    assert.equal(task.resolved_alias, MOCK_ALIAS);
    await coordinator.reviewTask({ swarm_id: init.swarm_id, task_id: task.task_id, verdict: "accept" });
    const final = coordinator.mergeSwarm({
      swarm_id: init.swarm_id,
      gate_results: [{ gate_id: "gate_restoration", passed: true }],
    });
    assert.equal(final.status, "delivered");
    assert.ok(mock.calls.length >= 1);
    assert.equal(final.team_deliverables.length, 1);
  });
});
