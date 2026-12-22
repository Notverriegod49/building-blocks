import type {
  ClassificationResult,
  Complexity,
  InterfaceContract,
  PlannedTeam,
  RoleProfile,
  SwarmPlan,
  TeamTemplate,
} from "../types.js";
import { BUILTIN_PROFILES } from "./builtins.js";

const XL_SIGNALS = [
  "enterprise", "production-grade", "full-scale", "comprehensive", "multi-region",
  "novel", "trilogy", "aaa", "open world", "entire platform", "complete suite", "xl",
];
const L_SIGNALS = [
  "advanced", "game-ready", "battle-worn", "detailed", "full-stack", "fullstack",
  "dashboard", "rest api", "deep", "whitepaper", "campaign", "launch", "rigged",
  "animation", "multi-channel", "end-to-end", "scalable", "complex",
];
const S_SIGNALS = [
  "simple", "quick", "minimal", "tiny", "basic", "prototype", "short", "brief",
  "one-page", "small", "sketch", "draft",
];

export class ProfileRegistry {
  private profiles = new Map<string, RoleProfile>();

  constructor(initial: RoleProfile[] = BUILTIN_PROFILES) {
    for (const p of initial) {
      this.profiles.set(p.profile_id, structuredClone(p));
    }
  }

  list(): RoleProfile[] {
    return Array.from(this.profiles.values()).map((p) => structuredClone(p));
  }

  get(profileId: string): RoleProfile | undefined {
    const found = this.profiles.get(profileId);
    return found ? structuredClone(found) : undefined;
  }

  registerCustom(profile: RoleProfile) {
    if (BUILTIN_PROFILES.some((p) => p.profile_id === profile.profile_id)) {
      throw new Error("Cannot replace a built-in profile. Choose a custom profile_id.");
    }
    return this.register(profile);
  }

  register(profile: RoleProfile): { replaced: boolean; profile: RoleProfile } {
    if (!profile.profile_id || !/^[a-z0-9_-]+$/i.test(profile.profile_id)) {
      throw new Error(`Invalid profile_id "${profile.profile_id}". Use alphanumeric, underscore, or hyphen.`);
    }
    if (!profile.domain || !profile.orchestrator_title) {
      throw new Error("Profile requires domain and orchestrator_title.");
    }
    if (!Array.isArray(profile.team_templates) || profile.team_templates.length === 0) {
      throw new Error("Profile requires at least one entry in team_templates.");
    }
    const replaced = this.profiles.has(profile.profile_id);
    const copy: RoleProfile = {
      ...structuredClone(profile),
      cross_cutting_teams: profile.cross_cutting_teams ?? [],
      keywords: profile.keywords ?? [profile.profile_id, profile.domain.toLowerCase()],
      integration_order:
        profile.integration_order && profile.integration_order.length > 0
          ? profile.integration_order
          : [
              ...profile.team_templates.map((t) => t.team_id),
              ...(profile.cross_cutting_teams ?? []).map((t) => t.team_id),
            ],
      acceptance_gates: profile.acceptance_gates ?? [],
      builtin: false,
    };
    this.profiles.set(copy.profile_id, copy);
    return { replaced, profile: structuredClone(copy) };
  }

  classify(
    request: string,
    profileHint?: string,
    complexityHint: Complexity | "auto" = "auto"
  ): ClassificationResult {
    const lower = request.toLowerCase();
    const complexity = complexityHint === "auto" ? estimateComplexity(lower) : complexityHint;

    if (profileHint) {
      if (profileHint === "custom") {
        return {
          profile_id: "custom",
          domain: "Custom Domain",
          complexity,
          deliverable_type: inferDeliverableType(lower),
          confidence: 0.5,
          matched_keywords: [],
          requires_meta_prompt: true,
          rationale: "Caller explicitly requested custom profile generation via meta-prompt.",
        };
      }
      const explicit = this.profiles.get(profileHint);
      if (explicit) {
        return {
          profile_id: explicit.profile_id,
          domain: explicit.domain,
          complexity,
          deliverable_type: inferDeliverableType(lower),
          confidence: 1.0,
          matched_keywords: explicit.keywords.filter((k) => lower.includes(k.toLowerCase())),
          requires_meta_prompt: false,
          rationale: `Explicitly selected profile "${explicit.profile_id}".`,
        };
      }
    }

    let best: { profile: RoleProfile; score: number; matched: string[] } | null = null;
    for (const profile of this.profiles.values()) {
      const matched: string[] = [];
      let score = 0;
      for (const kw of profile.keywords) {
        const k = kw.toLowerCase();
        const regex = new RegExp(`(^|[^a-z0-9])${escapeRegExp(k)}([^a-z0-9]|$)`, "i");
        if (regex.test(lower)) {
          matched.push(kw);
          score += k.includes(" ") ? 3 : 2;
        }
      }
      if (!best || score > best.score) {
        best = { profile, score, matched };
      }
    }

    if (!best || best.score < 2) {
      return {
        profile_id: "custom",
        domain: "Unclassified / Custom Domain",
        complexity,
        deliverable_type: inferDeliverableType(lower),
        confidence: 0,
        matched_keywords: [],
        requires_meta_prompt: true,
        rationale:
          "No built-in role profile matched the request with sufficient confidence. Use the unknown-domain meta-prompt (§3.4) to synthesize a real-world departmental role profile.",
      };
    }

    const confidence = Math.min(0.98, 0.45 + best.score * 0.08);
    return {
      profile_id: best.profile.profile_id,
      domain: best.profile.domain,
      complexity,
      deliverable_type: inferDeliverableType(lower),
      confidence: Number(confidence.toFixed(2)),
      matched_keywords: best.matched,
      requires_meta_prompt: false,
      rationale: `Matched "${best.profile.profile_id}" (score ${best.score}) via keywords: ${best.matched.join(", ")}.`,
    };
  }

  /**
   * Builds a well-staffed, ready-to-tailor SwarmPlan from a profile, request, and complexity.
   * Ensures enough teams and specialist subagents are created for each task.
   */
  buildSuggestedPlan(
    swarmId: string,
    profile: RoleProfile,
    request: string,
    complexity: Complexity,
    maxTeams: number,
    maxSpecialistsPerTeam: number,
    mustInclude: string[] = [],
    mustExclude: string[] = []
  ): SwarmPlan {
    const lower = request.toLowerCase();
    const excludeSet = new Set(mustExclude);
    const includeSet = new Set(mustInclude);

    const allTemplates: TeamTemplate[] = [...profile.team_templates, ...profile.cross_cutting_teams];
    const selected: TeamTemplate[] = [];

    for (const tmpl of allTemplates) {
      if (excludeSet.has(tmpl.team_id)) continue;
      if (!tmpl.optional || includeSet.has(tmpl.team_id)) {
        selected.push(tmpl);
        continue;
      }
      // Include optional teams when the brief hints at them or complexity is L/XL
      if (shouldIncludeOptionalTeam(profile.profile_id, tmpl, lower, complexity)) {
        selected.push(tmpl);
      }
    }

    const adaptationNotes: string[] = [];
    let teams: PlannedTeam[] = selected.map((tmpl) => templateToPlannedTeam(tmpl, complexity, maxSpecialistsPerTeam));

    // Brief-aware adaptations for 3d_character
    if (profile.profile_id === "3d_character") {
      if (complexity === "S" && teams.length > maxTeams) {
        // Merge the 3 body teams into one cohesive "body" team on tiny budgets
        const bodyIds = new Set(["head_and_face", "torso_and_arms", "legs_and_feet"]);
        const bodyTeams = teams.filter((t) => bodyIds.has(t.team_id));
        if (bodyTeams.length === 3) {
          teams = teams.filter((t) => !bodyIds.has(t.team_id));
          teams.splice(1, 0, {
            team_id: "body",
            name: "Body (Merged)",
            lead_title: "Character Body Lead",
            mandate: "Deliver head, torso, arms, hands, legs, and feet meshes with consistent proportions and Y=0 grounding.",
            specialists: [
              { role_id: "head_face_modeler", count: 1 },
              { role_id: "torso_arm_modeler", count: 1 },
              { role_id: "leg_foot_modeler", count: 1 },
              { role_id: "anatomy_checker", count: 1 },
            ],
            consumes: ["proportion_sheet", "style_guide"],
            produces: ["head_mesh", "upper_body_mesh", "lower_body_mesh", "base_mesh_measurements"],
          });
          adaptationNotes.push("Merged head/torso/legs into a single Body team due to S complexity and max_teams constraint.");
        }
      }
      if ((lower.includes("armor") || lower.includes("knight")) && (complexity === "L" || complexity === "XL")) {
        const idx = teams.findIndex((t) => t.team_id === "clothing");
        if (idx !== -1 && teams.length + 1 <= maxTeams) {
          teams.splice(
            idx,
            1,
            {
              team_id: "armor_plates",
              name: "Armor Plates",
              lead_title: "Hard-Surface Armor Lead",
              mandate: "Model all articulated armor plates (helm, cuirass, pauldrons, gauntlets, greaves) and fasteners.",
              specialists: [
                { role_id: "helm_cuirass_modeler", count: 1 },
                { role_id: "limb_armor_modeler", count: Math.min(2, maxSpecialistsPerTeam - 2) },
                { role_id: "armor_fastener_specialist", count: 1 },
              ],
              consumes: ["base_mesh_measurements", "head_measurements", "style_guide"],
              produces: ["armor_meshes", "armor_uv_islands"],
            },
            {
              team_id: "undergarments_cloth",
              name: "Under-Garments & Cloth",
              lead_title: "Soft-Goods Costume Lead",
              mandate: "Model gambeson, maille, surcoat/tabard, belts, and layered cloth beneath and around armor.",
              specialists: [
                { role_id: "garment_modeler", count: 1 },
                { role_id: "maille_specialist", count: 1 },
                { role_id: "pattern_fold_specialist", count: 1 },
              ],
              consumes: ["base_mesh_measurements", "style_guide"],
              produces: ["cloth_meshes"],
            }
          );
          adaptationNotes.push("Split Clothing into Armor Plates and Under-Garments & Cloth for hard-surface vs. cloth pipeline separation.");
        }
      }
      if (lower.includes("battle-worn") || lower.includes("weathered") || lower.includes("worn")) {
        const tex = teams.find((t) => t.team_id === "texturing");
        if (tex && !tex.specialists.some((s) => s.role_id === "weathering_wear_specialist")) {
          const total = tex.specialists.reduce((acc, s) => acc + s.count, 0);
          if (total < maxSpecialistsPerTeam) {
            tex.specialists.push({ role_id: "weathering_wear_specialist", title: "Weathering & Wear Specialist", count: 1 });
            adaptationNotes.push("Added weathering_wear_specialist to Texturing for battle-worn surface storytelling.");
          }
        }
      }
    }

    // Brief-aware adaptations for data_analysis
    if (profile.profile_id === "data_analysis" && complexity === "L") {
      // The non-modeling (descriptive) L plan otherwise staffs 13 specialists,
      // one short of the published L floor (14). Add a segmentation/cohort pass
      // to Exploration so the floor is reachable without the optional modeling
      // team, which stays dropped for purely descriptive briefs.
      const exploration = teams.find((t) => t.team_id === "exploration");
      if (exploration && !exploration.specialists.some((s) => s.role_id === "segmentation_specialist")) {
        const total = exploration.specialists.reduce((acc, s) => acc + s.count, 0);
        if (total < maxSpecialistsPerTeam) {
          exploration.specialists.push({ role_id: "segmentation_specialist", title: "Segmentation & Cohort Specialist", count: 1 });
          adaptationNotes.push("Added segmentation_specialist to Exploration so the descriptive L plan meets the 14-specialist floor without the optional modeling team.");
        }
      }
    }

    // Respect maxTeams without dropping cross-cutting QA teams
    if (teams.length > maxTeams) {
      const qaIds = new Set(profile.cross_cutting_teams.map((t) => t.team_id));
      const kept = teams.filter((t) => !qaIds.has(t.team_id)).slice(0, Math.max(1, maxTeams - qaIds.size));
      const qa = teams.filter((t) => qaIds.has(t.team_id)).slice(0, maxTeams - kept.length);
      teams = [...kept, ...qa];
      adaptationNotes.push(`Trimmed team count to max_teams=${maxTeams} while preserving cross-cutting QA/review teams.`);
    }

    const contracts = synthesizeContracts(teams);
    const activeIds = new Set(teams.map((t) => t.team_id));
    const ordered = profile.integration_order.filter((id) => activeIds.has(id));
    for (const t of teams) {
      if (!ordered.includes(t.team_id)) ordered.push(t.team_id);
    }

    return {
      swarm_id: swarmId,
      profile_id: profile.profile_id,
      domain: profile.domain,
      complexity,
      deliverables: [
        {
          id: "d1",
          description: `Complete integrated deliverable for: ${request}`,
          acceptance: ["All required team deliverables accepted by their leads", "All interface contracts satisfied", "Final QA/orchestrator gate passed"],
        },
      ],
      teams,
      contracts,
      integration_order: ordered,
      gates: structuredClone(profile.acceptance_gates),
      style_guide: {
        domain: profile.domain,
        conventions: "All teams must obey written interface contracts, units, and naming conventions.",
      },
      adaptation_notes: adaptationNotes,
    };
  }
}

function estimateComplexity(lower: string): Complexity {
  if (XL_SIGNALS.some((s) => lower.includes(s))) return "XL";
  const lHits = L_SIGNALS.filter((s) => lower.includes(s)).length;
  const sHits = S_SIGNALS.filter((s) => lower.includes(s)).length;
  if (lHits >= 2 || (lHits >= 1 && lower.length > 100)) return "L";
  if (sHits >= 1 && lHits === 0) return "S";
  if (lHits === 1 || lower.split(/\s+/).length >= 16) return "M";
  return "M";
}

function inferDeliverableType(lower: string): string {
  // Word-boundary matching avoids substring leaks ("characters" != "character",
  // "modeling" != "model", "rapid" != "api"). A manuscript brief that merely
  // mentions literary "characters" must not be labeled a 3D asset, so creative
  // signals win unless an explicit 3D production signal is present.
  const creative = /\b(story|novel|novella|fiction|script|screenplay|manuscript|worldbuilding|anthology)\b/;
  const threeDProduction = /\b(3d|sculpt|mesh|blender|zbrush|maya|topology|uv|pbr|rig|rigging|groom)\b/;
  if (creative.test(lower) && !threeDProduction.test(lower)) return "manuscript";
  if (/\b3d\b|\bmodel\b|\bcharacter\b/.test(lower)) return "3d_asset_package";
  if (/\b(api|app|server|mcp)\b/.test(lower)) return "software_system";
  if (/\b(report|research|whitepaper)\b/.test(lower)) return "research_report";
  if (creative.test(lower)) return "manuscript";
  if (/\b(campaign|marketing)\b/.test(lower)) return "campaign_kit";
  if (/\b(game|gdd)\b/.test(lower)) return "game_design_package";
  if (/\b(dataset|analytics|forecast)\b/.test(lower)) return "analytics_delivery";
  return "integrated_deliverable";
}

function shouldIncludeOptionalTeam(
  profileId: string,
  tmpl: TeamTemplate,
  lower: string,
  complexity: Complexity
): boolean {
  // Optional-team triggers use word boundaries so substrings cannot force a
  // team in (e.g. /ui/ must not match "build"; /model/ must not match "modeling"
  // in a purely descriptive brief). Prefix stems are kept where the domain
  // genuinely inflects (animat*, classif*, predict*, model/modeling/models).
  if (profileId === "3d_character" && tmpl.team_id === "rigging") {
    return /\brig(?:ging|ged)?\b|\banimat|\bpos(?:e|es|ed|ing)\b|\bplayable\b|\bskeleton\b|\bblendshape/.test(lower);
  }
  if (profileId === "3d_character" && tmpl.team_id === "presentation_export") {
    return /\b(bust|statue|statuette|display|static|print|figurine|figure|collectible|turntable|render|export|gltf|fbx|usd|lod)\b/.test(lower);
  }
  if (profileId === "software_project" && tmpl.team_id === "frontend") {
    return /\b(frontend|ui|web|react|dashboard|pages?|app|full-?stack|vue|svelte|next)\b/.test(lower);
  }
  if (profileId === "data_analysis" && tmpl.team_id === "modeling") {
    return /\bmodel(?:ing|s)?\b|\bpredict|\bforecast|\bml\b|\bmachine learning\b|\bchurn\b|\bregression\b|\bclassif|\bcausal\b/.test(lower);
  }
  if (profileId === "game_design" && tmpl.team_id === "narrative") {
    return complexity === "L" || complexity === "XL" || /\b(story|rpg|quest|narrative|dialogue|campaign|lore)\b/.test(lower);
  }
  return complexity === "XL";
}

function templateToPlannedTeam(
  tmpl: TeamTemplate,
  complexity: Complexity,
  maxSpecialistsPerTeam: number
): PlannedTeam {
  const multiplier = complexity === "XL" ? 1.5 : complexity === "L" ? 1.25 : 1;
  const specialists = tmpl.specialists.map((s) => {
    const base = s.default_count ?? 1;
    let count = base;
    if (complexity === "S" && base > 1) {
      count = Math.max(s.min_count ?? 1, base - 1);
    } else if (complexity === "L" || complexity === "XL") {
      count = Math.max(base, Math.round(base * multiplier));
    }
    return {
      role_id: s.role_id,
      title: s.title,
      count: Math.max(1, count),
    };
  });

  // Ensure team total stays within maxSpecialistsPerTeam while keeping at least 1 per role where possible
  let total = specialists.reduce((acc, s) => acc + s.count, 0);
  while (total > maxSpecialistsPerTeam) {
    const largest = specialists.find((s) => s.count > 1);
    if (!largest) break;
    largest.count -= 1;
    total -= 1;
  }

  return {
    team_id: tmpl.team_id,
    name: tmpl.name,
    lead_title: tmpl.lead_title,
    mandate: tmpl.mandate,
    specialists: specialists.slice(0, maxSpecialistsPerTeam),
    consumes: [...tmpl.consumes],
    produces: [...tmpl.produces],
    optional: tmpl.optional,
    owns: tmpl.owns ? [...tmpl.owns] : [tmpl.mandate],
    does_not_own: tmpl.does_not_own ? [...tmpl.does_not_own] : ["other teams' deliverables"],
  };
}

function synthesizeContracts(teams: PlannedTeam[]): InterfaceContract[] {
  const contracts: InterfaceContract[] = [];
  const producers = new Map<string, string[]>();
  for (const t of teams) {
    for (const art of t.produces) {
      if (!producers.has(art)) producers.set(art, []);
      producers.get(art)!.push(t.team_id);
    }
  }

  const seen = new Set<string>();
  let phase = 1;
  for (const consumer of teams) {
    for (const art of consumer.consumes) {
      const fromTeams = producers.get(art) ?? [];
      for (const from of fromTeams) {
        if (from === consumer.team_id) continue;
        const id = `${from}_to_${consumer.team_id}_${art}`.replace(/[^a-z0-9_]/gi, "_");
        if (seen.has(id)) continue;
        seen.add(id);
        contracts.push({
          contract_id: id,
          from_team: from,
          to_team: consumer.team_id,
          artifact: art,
          format: "json",
          due_phase: phase,
          version: 1,
        });
      }
    }
    phase += 1;
  }

  return contracts;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
