/**
 * Owned regression coverage for the profile defects fixed in this round.
 *
 * Complements tests/profile-matrix.test.ts (which is not edited). Focuses on:
 *   1. Classification fixes: literary "characters" must not label a manuscript
 *      as a 3D asset; "modeling" must not leak into the 3D branch; optional-team
 *      triggers must respect word boundaries ("ui" inside "build").
 *   2. Staffing fixes: every previously-failing floor is now reachable and the
 *      profile's own suggested plan is accepted by submitPlan(strict_staffing).
 *   3. The autonomous planning contract (autonomy.ts planningRound): build the
 *      suggested plan, optionally scale it with scalePlanStaffing, then submit
 *      with strict_staffing defaulting to TRUE — the path approve_suggested
 *      takes — must accept the plan for the fixed profiles/tiers.
 *
 * Offline only: MockAdapter, no network, no live providers.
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
import type { Complexity, RoleProfile, SwarmPlan } from "../src/types.js";

const MOCK_ALIAS = "specialist_default";

const REPRESENTATIVE: Record<string, string> = {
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

const OPTIONAL_DROPPED: Record<string, string> = {
  software_project: "Create a headless rest api backend service with typescript and a database",
  "3d_character": "Sculpt a comprehensive full-scale 3d character bust statue, static display piece",
  data_analysis: "Produce a full-scale analytics report describing csv dataset metrics and statistics",
  game_design: "Design a comprehensive abstract arcade puzzle game with mechanics and balance",
};

function byId(id: string): RoleProfile {
  const p = BUILTIN_PROFILES.find((x) => x.profile_id === id);
  assert.ok(p, `built-in profile "${id}" must exist`);
  return p;
}

function planSpecialists(plan: SwarmPlan): number {
  return plan.teams.reduce((acc, t) => acc + t.specialists.reduce((a, s) => a + Math.max(0, s.count), 0), 0);
}

async function initFor(brief: string, complexity: Complexity) {
  const { registry } = createDefaultAdapterRegistry();
  registry.register(
    new MockAdapter("mock", async () => ({
      text: JSON.stringify({
        status: "complete",
        deliverable: { result: "ok" },
        assumptions: [],
        needs: [],
        self_check: { passed: true, notes: "mock-ok" },
      }),
      usage: { input_tokens: 100, output_tokens: 50 },
    }))
  );
  const { coordinator } = createBuildingBlocksServer({ adapters: registry });
  const init = await coordinator.initSwarm({
    request: brief,
    complexity,
    models: {
      [MOCK_ALIAS]: {
        provider: "mock",
        model: "mock-fast",
        cost_tier: 0,
        tags: ["general", "reasoning", "code", "vision", "long_context"],
      },
    },
    model_bindings: { tiers: { orchestrator: MOCK_ALIAS, team_lead: MOCK_ALIAS, specialist: MOCK_ALIAS } },
    skip_validation_pings: true,
  });
  return { coordinator, init };
}

describe("Profile fixes: classification deliverable_type and word boundaries", () => {
  const registry = new ProfileRegistry();

  it("labels a novel brief mentioning literary 'characters' as a manuscript", () => {
    const res = registry.classify(REPRESENTATIVE.creative_writing, undefined, "M");
    assert.equal(res.profile_id, "creative_writing");
    assert.equal(res.deliverable_type, "manuscript");
  });

  it("does not treat 'modeling' as a 3D model signal for an analytics brief", () => {
    const res = registry.classify(REPRESENTATIVE.data_analysis, undefined, "M");
    assert.equal(res.profile_id, "data_analysis");
    assert.equal(res.deliverable_type, "analytics_delivery");
  });

  it("keeps genuine 3D / software / research deliverable types", () => {
    assert.equal(registry.classify(REPRESENTATIVE["3d_character"], undefined, "M").deliverable_type, "3d_asset_package");
    assert.equal(registry.classify(REPRESENTATIVE.software_project, undefined, "M").deliverable_type, "software_system");
    assert.equal(registry.classify(REPRESENTATIVE.research_report, undefined, "M").deliverable_type, "research_report");
  });

  it("'ui' inside 'build' does not force the frontend team into a headless API brief", () => {
    const plan = registry.buildSuggestedPlan(
      "sw_headless",
      byId("software_project"),
      "Build a headless rest api backend service with typescript and a database",
      "M",
      DEFAULT_LIMITS.max_teams,
      DEFAULT_LIMITS.max_specialists_per_team
    );
    assert.ok(!plan.teams.some((t) => t.team_id === "frontend"));
  });

  it("a genuine web-app brief still includes the frontend team", () => {
    const plan = registry.buildSuggestedPlan(
      "sw_web",
      byId("software_project"),
      REPRESENTATIVE.software_project,
      "M",
      DEFAULT_LIMITS.max_teams,
      DEFAULT_LIMITS.max_specialists_per_team
    );
    assert.ok(plan.teams.some((t) => t.team_id === "frontend"));
  });

  it("descriptive analytics drops modeling; predictive analytics keeps it", () => {
    const descriptive = registry.buildSuggestedPlan(
      "sw_desc", byId("data_analysis"), OPTIONAL_DROPPED.data_analysis, "M",
      DEFAULT_LIMITS.max_teams, DEFAULT_LIMITS.max_specialists_per_team
    );
    assert.ok(!descriptive.teams.some((t) => t.team_id === "modeling"));
    const predictive = registry.buildSuggestedPlan(
      "sw_pred", byId("data_analysis"), REPRESENTATIVE.data_analysis, "M",
      DEFAULT_LIMITS.max_teams, DEFAULT_LIMITS.max_specialists_per_team
    );
    assert.ok(predictive.teams.some((t) => t.team_id === "modeling"));
  });

  it("abstract arcade M drops narrative; story-driven rpg keeps it", () => {
    const arcade = registry.buildSuggestedPlan(
      "sw_arcade", byId("game_design"), OPTIONAL_DROPPED.game_design, "M",
      DEFAULT_LIMITS.max_teams, DEFAULT_LIMITS.max_specialists_per_team
    );
    assert.ok(!arcade.teams.some((t) => t.team_id === "narrative"));
    const rpg = registry.buildSuggestedPlan(
      "sw_rpg", byId("game_design"), REPRESENTATIVE.game_design, "M",
      DEFAULT_LIMITS.max_teams, DEFAULT_LIMITS.max_specialists_per_team
    );
    assert.ok(rpg.teams.some((t) => t.team_id === "narrative"));
  });

  it("static bust drops rigging but adds presentation/export; rigged brief keeps rigging", () => {
    const bust = registry.buildSuggestedPlan(
      "sw_bust", byId("3d_character"), OPTIONAL_DROPPED["3d_character"], "XL",
      DEFAULT_LIMITS.max_teams, DEFAULT_LIMITS.max_specialists_per_team
    );
    assert.ok(!bust.teams.some((t) => t.team_id === "rigging"));
    assert.ok(bust.teams.some((t) => t.team_id === "presentation_export"));
    const rigged = registry.buildSuggestedPlan(
      "sw_rigged", byId("3d_character"),
      "Create a comprehensive full-scale 3d character of a stylized sky explorer, rigged for animation",
      "XL", DEFAULT_LIMITS.max_teams, DEFAULT_LIMITS.max_specialists_per_team
    );
    assert.ok(rigged.teams.some((t) => t.team_id === "rigging"));
    assert.ok(!rigged.teams.some((t) => t.team_id === "presentation_export"));
  });
});

describe("Profile fixes: strict submit accepts the previously-failing floors", () => {
  const cases: Array<{ id: string; brief: string; tier: Complexity }> = [
    { id: "research_report", brief: REPRESENTATIVE.research_report, tier: "XL" },
    { id: "game_design", brief: REPRESENTATIVE.game_design, tier: "XL" },
    { id: "marketing_campaign", brief: REPRESENTATIVE.marketing_campaign, tier: "L" },
    { id: "software_project", brief: OPTIONAL_DROPPED.software_project, tier: "L" },
    { id: "software_project", brief: OPTIONAL_DROPPED.software_project, tier: "XL" },
    { id: "3d_character", brief: OPTIONAL_DROPPED["3d_character"], tier: "XL" },
    { id: "data_analysis", brief: OPTIONAL_DROPPED.data_analysis, tier: "M" },
    { id: "data_analysis", brief: OPTIONAL_DROPPED.data_analysis, tier: "XL" },
    { id: "game_design", brief: OPTIONAL_DROPPED.game_design, tier: "M" },
  ];
  for (const { id, brief, tier } of cases) {
    it(`${id} ${tier} suggested plan meets its floor and passes submitPlan(strict_staffing)`, async () => {
      const profile = byId(id);
      const { coordinator, init } = await initFor(brief, tier);
      assert.ok(init.suggested_plan);
      const plan = init.suggested_plan;
      const floor = profile.min_staffing![tier];
      const effectiveMinTeams = Math.min(floor.min_teams, init.limits.max_teams);
      assert.ok(plan.teams.length >= effectiveMinTeams, `${id} ${tier}: ${plan.teams.length} teams < ${effectiveMinTeams}`);
      assert.ok(planSpecialists(plan) >= floor.min_specialists, `${id} ${tier}: ${planSpecialists(plan)} specialists < ${floor.min_specialists}`);
      assert.doesNotThrow(() => coordinator.submitPlan(plan, { strict_staffing: true }));
    });
  }
});

describe("Profile fixes: autonomous planning contract (approve_suggested + staffing scale, strict default)", () => {
  // Mirrors autonomy.ts planningRound: buildSuggestedPlan -> scalePlanStaffing ->
  // submitPlan({ strict_staffing: true }). The profile's own plan must survive
  // scaling and still be accepted strictly for the fixed XL/L cases.
  const cases: Array<{ id: string; brief: string; tier: Complexity; target_specialists: number }> = [
    { id: "research_report", brief: REPRESENTATIVE.research_report, tier: "XL", target_specialists: 40 },
    { id: "game_design", brief: REPRESENTATIVE.game_design, tier: "XL", target_specialists: 36 },
    { id: "software_project", brief: OPTIONAL_DROPPED.software_project, tier: "XL", target_specialists: 36 },
    { id: "data_analysis", brief: OPTIONAL_DROPPED.data_analysis, tier: "XL", target_specialists: 24 },
  ];
  for (const { id, brief, tier, target_specialists } of cases) {
    it(`${id} ${tier} scaled suggested plan is accepted strictly`, async () => {
      const profile = byId(id);
      const { coordinator, init } = await initFor(brief, tier);
      assert.ok(init.suggested_plan);
      const { plan: scaled } = scalePlanStaffing(
        init.suggested_plan,
        { target_specialists },
        init.limits
      );
      const floor = profile.min_staffing![tier];
      assert.ok(scaled.teams.length >= Math.min(floor.min_teams, init.limits.max_teams));
      assert.ok(planSpecialists(scaled) >= floor.min_specialists);
      for (const t of scaled.teams) {
        const count = t.specialists.reduce((a, s) => a + s.count, 0);
        assert.ok(count >= 1 && count <= init.limits.max_specialists_per_team);
      }
      const active = new Set(scaled.teams.map((t) => t.team_id));
      for (const c of scaled.contracts) {
        assert.ok(active.has(c.from_team) && active.has(c.to_team));
      }
      assert.doesNotThrow(() => coordinator.submitPlan(scaled, { strict_staffing: true }));
    });
  }
});
