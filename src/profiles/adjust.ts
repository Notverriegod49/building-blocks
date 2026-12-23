import { InvalidDecision } from "../decision-errors.js";
import type { JSONSchema, PlannedTeam, SwarmPlan } from "../types.js";
import { synthesizeContracts, withSuppliedInputs } from "./registry.js";

/** One team of an adjusted plan. Anything left out keeps the suggested value. */
export interface TeamChoice {
  team_id: string;
  /** Suggested team whose lead and roles a new team copies. */
  like?: string;
  mandate?: string;
  owns?: string[];
  /** Specialists in total, spread over the team's roles. */
  specialists?: number;
  /** Teams whose accepted work this one needs first. */
  after?: string[];
}

export const TEAM_CHOICES_SCHEMA: JSONSchema = {
  type: "array",
  items: {
    type: "object",
    properties: {
      team_id: { type: "string" },
      like: { type: "string" },
      mandate: { type: "string" },
      owns: { type: "array", items: { type: "string" } },
      specialists: { type: "integer" },
      after: { type: "array", items: { type: "string" } },
    },
    required: ["team_id"],
  },
};

/** Spread a head count over a team's roles, in order. With fewer people than roles, the later roles go. */
function spread(team: PlannedTeam, total: number): PlannedTeam["specialists"] {
  if (!Number.isSafeInteger(total) || total < 1) throw new InvalidDecision(`Team "${team.team_id}" needs at least one specialist.`, "plan");
  const roles = team.specialists.slice(0, total);
  return roles.map((role, i) => ({ ...role, count: Math.floor(total / roles.length) + Number(i < total % roles.length) }));
}

/**
 * Build a full plan from the suggested one and a short list of teams, so a
 * planner can resize a swarm without writing every contract and gate again.
 * Teams that aren't listed are dropped. Contracts follow the teams that remain.
 */
export function adjustPlan(suggested: SwarmPlan, choices: TeamChoice[]): SwarmPlan {
  const fail = (message: string): never => { throw new InvalidDecision(message, "plan"); };
  if (!choices.length) fail("List at least one team.");
  const known = new Map(suggested.teams.map((t) => [t.team_id, t]));
  const ids = new Set(choices.map((c) => c.team_id));
  if (ids.size !== choices.length) fail("Each team_id may appear once.");

  const source = (choice: TeamChoice): PlannedTeam => {
    const id = choice.like ?? (known.has(choice.team_id) ? choice.team_id : known.size === 1 ? suggested.teams[0].team_id : undefined);
    const team = id === undefined ? undefined : known.get(id);
    return team ?? fail(`Team "${choice.team_id}" needs like, set to a suggested team: ${[...known.keys()].join(", ")}.`);
  };

  // A copy makes its own version of each artifact, and whoever used the original uses them all.
  const made = new Map<string, string[]>();
  const teams = choices.map((choice): PlannedTeam => {
    const from = source(choice);
    const copy = choice.team_id !== from.team_id;
    const produces = from.produces.map((artifact) => {
      const name = copy ? `${choice.team_id}_${artifact}` : artifact;
      made.set(artifact, [...(made.get(artifact) ?? []), name]);
      return name;
    });
    const mandate = choice.mandate?.trim() || from.mandate;
    return {
      ...structuredClone(from),
      team_id: choice.team_id,
      ...(copy ? { name: choice.team_id.replace(/[_-]+/g, " ") } : {}),
      mandate,
      owns: choice.owns?.length ? [...choice.owns] : choice.mandate || copy ? [mandate] : from.owns,
      specialists: choice.specialists === undefined ? structuredClone(from.specialists) : spread(from, choice.specialists),
      produces,
    };
  });
  const byId = new Map(teams.map((t) => [t.team_id, t]));
  teams.forEach((team, i) => {
    const needs = team.consumes.flatMap((artifact) => made.get(artifact) ?? [artifact]).filter((artifact) => !team.produces.includes(artifact));
    for (const id of choices[i].after ?? []) {
      if (id === team.team_id || !byId.has(id)) fail(`"${team.team_id}" can't come after "${id}". Use the team_id of another listed team.`);
      needs.push(...byId.get(id)!.produces);
    }
    team.consumes = [...new Set(needs)];
  });

  // Keep the suggested order, but never place a team before one it comes after.
  const rank = (choice: TeamChoice) => suggested.integration_order.indexOf(source(choice).team_id);
  const waiting = choices.map((choice, i) => ({ choice, i })).sort((a, b) => rank(a.choice) - rank(b.choice) || a.i - b.i);
  const order: string[] = [];
  while (waiting.length) {
    const at = waiting.findIndex(({ choice }) => (choice.after ?? []).every((id) => order.includes(id)));
    if (at < 0) fail(`These teams wait for each other: ${waiting.map(({ choice }) => choice.team_id).join(", ")}.`);
    order.push(waiting.splice(at, 1)[0].choice.team_id);
  }
  const supplied = withSuppliedInputs(teams);
  return {
    ...structuredClone(suggested),
    teams: supplied,
    contracts: synthesizeContracts(supplied),
    integration_order: order,
  };
}
