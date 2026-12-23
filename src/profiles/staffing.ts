import { withSuppliedInputs } from "./registry.js";
import type { PlannedTeam, SwarmLimits, SwarmPlan } from "../types.js";

export interface StaffingTargets {
  target_teams?: number;
  target_specialists?: number;
}

export interface StaffingResult {
  plan: SwarmPlan;
  notes: string[];
}

function teamSpecialistCount(team: PlannedTeam): number {
  return team.specialists.reduce((acc, s) => acc + Math.max(0, s.count), 0);
}

/**
 * Deterministically scale a suggested SwarmPlan toward explicit team/specialist
 * targets while respecting swarm limits. Cross-cutting QA teams are preserved
 * when trimming. Profile minimum-staffing floors are enforced later by
 * SwarmCoordinator.submitPlan({ strict_staffing }).
 */
export function scalePlanStaffing(
  plan: SwarmPlan,
  targets: StaffingTargets,
  limits: SwarmLimits
): StaffingResult {
  const scaled: SwarmPlan = structuredClone(plan);
  const notes: string[] = [];
  const qaIds = new Set(
    plan.teams.filter((t) => t.optional === false && /qa|review|verification|integration/i.test(t.team_id)).map((t) => t.team_id)
  );

  const targetTeams = targets.target_teams;
  if (typeof targetTeams === "number" && targetTeams > 0) {
    const capped = Math.min(targetTeams, limits.max_teams);
    if (capped < targetTeams) {
      notes.push(`target_teams ${targetTeams} capped to max_teams ${limits.max_teams}.`);
    }
    if (scaled.teams.length > capped) {
      const kept: PlannedTeam[] = [];
      const droppable: PlannedTeam[] = [];
      for (const t of scaled.teams) {
        if (qaIds.has(t.team_id) || !t.optional) kept.push(t);
        else droppable.push(t);
      }
      // Trim optional teams first, then non-QA teams from the end, never below 1.
      while (kept.length + droppable.length > capped && droppable.length > 0) droppable.pop();
      while (kept.length + droppable.length > capped && kept.length > 1) {
        const idx = kept.findIndex((t) => !qaIds.has(t.team_id));
        if (idx === -1) break;
        kept.splice(idx, 1);
      }
      const before = scaled.teams.length;
      scaled.teams = [...kept, ...droppable].slice(0, Math.max(1, capped));
      notes.push(`Trimmed teams from ${before} to ${scaled.teams.length} (target_teams=${capped}).`);
    } else if (scaled.teams.length < capped) {
      notes.push(
        `target_teams=${capped} exceeds the ${scaled.teams.length} team(s) the profile suggests; keeping profile teams (the orchestrator may add teams via submit_plan).`
      );
    }
  }

  const targetSpecialists = targets.target_specialists;
  if (typeof targetSpecialists === "number" && targetSpecialists > 0 && scaled.teams.length > 0) {
    const perTeamCap = limits.max_specialists_per_team;
    const maxPossible = scaled.teams.length * perTeamCap;
    const goal = Math.min(targetSpecialists, maxPossible);
    if (goal < targetSpecialists) {
      notes.push(
        `target_specialists ${targetSpecialists} capped to ${goal} by max_specialists_per_team (${perTeamCap}) across ${scaled.teams.length} team(s).`
      );
    }

    let total = scaled.teams.reduce((acc, t) => acc + teamSpecialistCount(t), 0);
    if (total > goal) {
      // Reduce the largest groups round-robin, keeping at least 1 per group.
      let guard = total - goal + scaled.teams.length * perTeamCap + 1;
      while (total > goal && guard-- > 0) {
        let best: { team: PlannedTeam; group: number } | null = null;
        for (const t of scaled.teams) {
          for (let i = 0; i < t.specialists.length; i++) {
            if (t.specialists[i].count > 1 && (!best || t.specialists[i].count > best.team.specialists[best.group].count)) {
              best = { team: t, group: i };
            }
          }
        }
        if (!best) break;
        best.team.specialists[best.group].count -= 1;
        total -= 1;
      }
      notes.push(`Reduced specialist staffing to ${total} (target_specialists=${goal}).`);
    } else if (total < goal) {
      // Grow groups round-robin up to the per-team cap.
      let guard = goal - total + scaled.teams.length * perTeamCap + 1;
      while (total < goal && guard-- > 0) {
        let grew = false;
        for (const t of scaled.teams) {
          if (total >= goal) break;
          if (teamSpecialistCount(t) >= perTeamCap) continue;
          const smallest = t.specialists.reduce(
            (min, s, i) => (s.count < t.specialists[min].count ? i : min),
            0
          );
          t.specialists[smallest].count += 1;
          total += 1;
          grew = true;
        }
        if (!grew) break;
      }
      notes.push(`Grew specialist staffing to ${total} (target_specialists=${goal}).`);
    }
  }

  const activeIds = new Set(scaled.teams.map((t) => t.team_id));
  scaled.integration_order = scaled.integration_order.filter((id) => activeIds.has(id));
  for (const t of scaled.teams) {
    if (!scaled.integration_order.includes(t.team_id)) scaled.integration_order.push(t.team_id);
  }
  scaled.teams = withSuppliedInputs(scaled.teams);
  scaled.contracts = scaled.contracts.filter((c) => activeIds.has(c.from_team) && activeIds.has(c.to_team));
  scaled.adaptation_notes = [...(scaled.adaptation_notes ?? []), ...notes];

  return { plan: scaled, notes };
}
