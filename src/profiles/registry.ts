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

/** Work on code that already exists. Building something new needs design first, so it isn't here. */
const CHANGES = /\b(fix(es|ing)?|debug|refactor(ing)?|migrat(e|ing|ion)|convert|port|rename|replace|remove|delete|upgrade|bump|optimi[sz](e|ing|ation)|speed(ing)? up|improve(ments?)?|clean ?up|simplify|modernize|extend|update|change|add|adjust|review|audit|find|investigate|increase|reduce)\b/;
const CREATES = /^\W*(please |can you |could you |help me |i want (you )?to |let'?s |we need to )*(build|create|develop|design|make|scaffold|implement|write|start|launch)\b/;
/** A new system, even when the request also uses words from existing code. A new test or endpoint is still a change. */
const NEW_SYSTEM = /\bfrom scratch\b|^\W*(please |can you |could you |help me |i want (you )?to |let'?s |we need to )*(build|create|develop|design|scaffold)\b(?!.*\b(tests?|endpoint|component|function|method|flag|script|hook|button|field)\b)/;
/** Code words that other subjects use too. On their own they don't outweigh another subject. */
const SHARED_WORDS = new Set(["fix", "typo", "class", "method", "function", "module", "performance", "component", "flag", "regression", "rename"]);
const PLACE = "(bug|file|function|method|line|flag|test|field|button|endpoint|route|message|label|import|constant|option|parameter|column|comment|check|hook|script|error|warning|call ?site|place)";
const PLACES = "(bugs|files|functions|methods|classes|modules|components|lines|flags|tests|fields|buttons|endpoints|routes|messages|labels|imports|constants|options|parameters|columns|comments|checks|hooks|scripts|pages|screens|packages|services|queries|errors|warnings|usages|call ?sites|calls|places|typos|handlers|controllers|views|models|tables)";
/** One named place to change. */
const ONE_PLACE = /\b(typo|one[- ]line(r)?|off[- ]by[- ]one|bump)\b/;
const NARROW_CHANGE = new RegExp(`\\b(a|an|one|single|this|the) ([\\w-]+ ){0,2}${PLACE}\\b`);
/** Many places alike, or the whole codebase. */
const WIDE_CHANGE = new RegExp(`\\b(all|\\d{2,}) (of )?([\\w-]+ ){0,3}${PLACES}\\b|\\b(every|each) ([\\w-]+ ){0,2}(class|module|component|page|screen|package|service|${PLACE.slice(1)}\\b|\\b(across|throughout|everywhere|codebase[- ]wide|repo(sitory)?[- ]wide)\\b|\\b(entire|whole) ([\\w-]+ )?(repo(sitory)?|codebase|project|app|application|package|module)\\b`);

/**
 * Teams of the software profile that small projects leave out. A project below
 * the listed size gets one only when the request mentions its subject.
 */
const SOFTWARE_FROM: Record<string, { size: Complexity; asked: RegExp }> = {
  architecture: { size: "M", asked: /\b(architect\w*|design|schema|contracts?)\b/ },
  review: { size: "M", asked: /\b(security|secure|review|audit|auth\w*|payments?)\b/ },
  data_infra: { size: "L", asked: /\b(database|sql|postgres\w*|mysql|sqlite|mongo\w*|migrations?|docker|kubernetes|k8s|terraform|deploy\w*|ci|cd|pipelines?|infra\w*)\b/ },
  docs_dx: { size: "L", asked: /\b(docs?|documentation|documented|readme|guides?|tutorials?)\b/ },
  observability: { size: "L", asked: /\b(observability|logging|logs|metrics|tracing|telemetry|monitor\w*|alerts?|alerting|slos?|reliab\w*|runbooks?)\b/ },
};
const SIZES: Complexity[] = ["S", "M", "L", "XL"];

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
    complexityHint: Complexity | "auto" = "auto",
    /** The swarm works in a project folder, so the work is code unless the request says otherwise. */
    workspace = false
  ): ClassificationResult {
    const lower = request.toLowerCase();
    const sized = (profileId: string) => complexityHint !== "auto" ? complexityHint
      : profileId === "code_change" ? estimateChange(lower) : estimateComplexity(lower);

    if (profileHint) {
      if (profileHint === "custom") {
        return {
          profile_id: "custom",
          domain: "Custom Domain",
          complexity: sized("custom"),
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
          complexity: sized(explicit.profile_id),
          deliverable_type: inferDeliverableType(lower),
          confidence: 1.0,
          matched_keywords: explicit.keywords.filter((k) => lower.includes(k.toLowerCase())),
          requires_meta_prompt: false,
          rationale: `Explicitly selected profile "${explicit.profile_id}".`,
        };
      }
    }

    type Match = { profile: RoleProfile; score: number; matched: string[] };
    let best = null as Match | null;
    /** The best match outside coding. */
    let other = null as Match | null;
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
      if (score >= 2 && !["code_change", "software_project"].includes(profile.profile_id) && (!other || score > other.score)) {
        other = { profile, score, matched };
      }
    }

    // Code words score for new systems. A request to change existing code needs people on the code, not departments.
    const changes = this.profiles.get("code_change");
    if (changes && best?.profile === changes && best.score >= 2) {
      const software = this.profiles.get("software_project");
      if (software && NEW_SYSTEM.test(lower)) best = { profile: software, score: best.score, matched: best.matched };
      else if (other && !workspace && best.matched.every((k) => SHARED_WORDS.has(k))) best = other;
    } else if (changes && best && (best.score < 2 ? workspace : best.profile.profile_id === "software_project" && CHANGES.test(lower) && !CREATES.test(lower))) {
      const matched = changes.keywords.filter((k) => new RegExp(`(^|[^a-z0-9])${escapeRegExp(k)}([^a-z0-9]|$)`, "i").test(lower));
      best = { profile: changes, score: Math.max(2, best.score), matched: [...new Set([...matched, ...best.matched])] };
      if (!best.matched.length) best.matched = ["workspace"];
    }

    if (!best || best.score < 2) {
      return {
        profile_id: "custom",
        domain: "Unclassified / Custom Domain",
        complexity: sized("custom"),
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
      complexity: sized(best.profile.profile_id),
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
      const from = profile.builtin && profile.profile_id === "software_project" ? SOFTWARE_FROM[tmpl.team_id] : undefined;
      if (from && !includeSet.has(tmpl.team_id) && SIZES.indexOf(complexity) < SIZES.indexOf(from.size) && !from.asked.test(lower)) continue;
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

    teams = withSuppliedInputs(teams);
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

/** Size of a change to existing code: how much of the code it touches, not how grand it sounds. */
function estimateChange(lower: string): Complexity {
  const plural = WIDE_CHANGE.test(lower);
  if (ONE_PLACE.test(lower) && !plural) return "S";
  if (plural || XL_SIGNALS.some((s) => new RegExp(`\\b${s}\\b`).test(lower))) return "L";
  if (estimateComplexity(lower) === "L") return "M";
  if (NARROW_CHANGE.test(lower) || S_SIGNALS.some((s) => new RegExp(`\\b${s}\\b`).test(lower))) return "S";
  return "M";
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
    let count = s.counts?.[complexity] ?? base;
    if (s.counts?.[complexity]) {
      // An exact count needs no scaling.
    } else if (complexity === "S" && base > 1) {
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

/**
 * Teams only receive what another team makes. When the maker isn't in the plan,
 * waiting for its work would block the team, so tell it to decide for itself.
 */
export function withSuppliedInputs(teams: PlannedTeam[]): PlannedTeam[] {
  const made = new Set(teams.flatMap((t) => t.produces));
  return teams.map((team) => {
    const missing = team.consumes.filter((artifact) => artifact !== "brief" && !made.has(artifact));
    if (!missing.length) return team;
    return { ...team, consumes: team.consumes.filter((artifact) => !missing.includes(artifact)),
      mandate: `${team.mandate} No team supplies ${missing.join(", ")}, so settle what you need of that yourselves.` };
  });
}

export function synthesizeContracts(teams: PlannedTeam[]): InterfaceContract[] {
  const contracts: InterfaceContract[] = [];
  const producers = new Map<string, string[]>();
  for (const t of teams) {
    for (const art of t.produces) {
      if (!producers.has(art)) producers.set(art, []);
      producers.get(art)!.push(t.team_id);
    }
  }

  const pairs = new Set<string>();
  const seen = new Set<string>();
  let phase = 1;
  for (const consumer of teams) {
    for (const art of consumer.consumes) {
      const fromTeams = producers.get(art) ?? [];
      for (const from of fromTeams) {
        if (from === consumer.team_id) continue;
        const pair = JSON.stringify([from, consumer.team_id, art]);
        if (pairs.has(pair)) continue;
        pairs.add(pair);
        const name = `${from}_to_${consumer.team_id}_${art}`.replace(/[^a-z0-9_]/gi, "_");
        // Different teams can end up with the same name, such as a-b and a_b.
        let id = name;
        for (let n = 2; seen.has(id); n++) id = `${name}_${n}`;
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
