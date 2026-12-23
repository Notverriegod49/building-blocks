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

/** The teams a gate covers in a plan: the ones it names, and every copy of them. */
export function gateScope(named: string[], teams: PlannedTeam[]): string[] {
  return [...new Set(named.flatMap((id) => {
    const covered = teams.filter((t) => t.team_id === id || t.like === id).map((t) => t.team_id);
    return covered.length ? covered : [id];
  }))];
}

/** Every team that must finish before each team, through contracts and `after`. */
function needs(plan: Pick<SwarmPlan, "teams" | "contracts">): Map<string, Set<string>> {
  const direct = new Map(plan.teams.map((t) => [t.team_id, new Set(t.after ?? [])]));
  for (const c of plan.contracts ?? []) direct.get(c.to_team)?.add(c.from_team);
  return direct;
}

/** A team that waits for another also needs to receive its work, so give every such pair a contract. */
export function connectOrder(plan: SwarmPlan): SwarmPlan {
  if (!Array.isArray(plan.teams) || !Array.isArray(plan.contracts)) return plan;
  const byId = new Map(plan.teams.map((t) => [t.team_id, t]));
  const contracts = [...plan.contracts];
  const ids = new Set(contracts.map((c) => c.contract_id));
  for (const team of plan.teams) {
    for (const id of new Set(team.after ?? [])) {
      const from = byId.get(id);
      if (!from || from === team || contracts.some((c) => c.from_team === id && c.to_team === team.team_id)) continue;
      const produces = from.produces.length ? from.produces : [`${id}_work`];
      for (const contract of synthesizeContracts([{ ...from, produces, consumes: [] }, { ...team, produces: [], consumes: produces }])) {
        let name = contract.contract_id;
        for (let n = 2; ids.has(name); n++) name = `${contract.contract_id}_${n}`;
        ids.add(name);
        contracts.push({ ...contract, contract_id: name });
      }
    }
  }
  return contracts.length === plan.contracts.length ? plan : { ...plan, contracts };
}

/** Problems with the order teams ask for. Contracts alone may run both ways, because teams can exchange work. */
export function orderProblems(plan: Pick<SwarmPlan, "teams" | "contracts">): string[] {
  const ids = new Set(plan.teams.map((t) => t.team_id));
  const direct = needs(plan);
  const reaches = (from: string, target: string, seen = new Set<string>()): boolean => {
    if (from === target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return [...direct.get(from) ?? []].some((next) => reaches(next, target, seen));
  };
  return plan.teams.flatMap((team) => (team.after ?? []).flatMap((id) =>
    !ids.has(id) || id === team.team_id ? [`"${team.team_id}" can't come after "${id}". Use the team_id of another team in the plan.`]
      : reaches(id, team.team_id) ? [`"${team.team_id}" can't come after "${id}", because "${id}" needs work from "${team.team_id}".`] : []));
}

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
    if (choice.like && choice.like !== choice.team_id && known.has(choice.team_id)) {
      fail(`"${choice.team_id}" is a suggested team, so it can't copy "${choice.like}". Use a new team_id for a copy.`);
    }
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
      ...(copy ? { name: choice.team_id.replace(/[_-]+/g, " "), like: from.team_id } : {}),
      ...(choice.after?.length ? { after: [...new Set(choice.after)] } : {}),
      mandate,
      owns: choice.owns?.length ? [...choice.owns] : choice.mandate || copy ? [mandate] : from.owns,
      specialists: choice.specialists === undefined ? structuredClone(from.specialists) : spread(from, choice.specialists),
      produces,
    };
  });
  const byId = new Map(teams.map((t) => [t.team_id, t]));
  teams.forEach((team, i) => {
    const inputs = team.consumes.flatMap((artifact) => made.get(artifact) ?? [artifact]).filter((artifact) => !team.produces.includes(artifact));
    for (const id of choices[i].after ?? []) {
      if (id === team.team_id || !byId.has(id)) fail(`"${team.team_id}" can't come after "${id}". Use the team_id of another listed team.`);
      inputs.push(...byId.get(id)!.produces);
    }
    team.consumes = [...new Set(inputs)];
  });

  const supplied = withSuppliedInputs(teams);
  const contracts = synthesizeContracts(supplied);
  const problems = orderProblems({ teams: supplied, contracts });
  if (problems.length) fail(problems.join(" "));

  // Keep the suggested order, but place a team after the ones it needs.
  const direct = needs({ teams: supplied, contracts });
  const rank = (choice: TeamChoice) => suggested.integration_order.indexOf(source(choice).team_id);
  const waiting = choices.map((choice, i) => ({ choice, i })).sort((a, b) => rank(a.choice) - rank(b.choice) || a.i - b.i);
  const order: string[] = [];
  while (waiting.length) {
    const ready = waiting.findIndex(({ choice }) => [...direct.get(choice.team_id)!].every((id) => order.includes(id)));
    // Teams that exchange work have no strict order. Only `after` is binding for them.
    const at = ready >= 0 ? ready : waiting.findIndex(({ choice }) => (choice.after ?? []).every((id) => order.includes(id)));
    order.push(waiting.splice(Math.max(at, 0), 1)[0].choice.team_id);
  }
  return {
    ...structuredClone(suggested),
    teams: supplied,
    contracts,
    integration_order: order,
    gates: structuredClone(suggested.gates).map((gate) => gate.teams ? { ...gate, teams: gateScope(gate.teams, supplied) } : gate),
  };
}
