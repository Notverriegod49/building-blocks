import { z } from "zod";

const id = z.string().trim().min(1);
const strings = z.array(z.string());
const dictionary = z.record(z.string(), z.unknown());

const count = z.int().nonnegative();
export const reportSchema = z.strictObject({
  path: id, format: z.enum(["junit", "json"]), min_passed: count,
  max_failures: count.optional(), max_skipped: count.optional(),
});

export const gateCheckSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("command"), command: id, report: reportSchema.optional() }),
  z.strictObject({ type: z.literal("file"), path: id, contains: z.string().min(1).optional(), json: z.boolean().optional() }),
]);

// One structural contract for model output, local submissions and recovered plans.
// Do not coerce counts, flags or identifiers from model-supplied data.
export const planSchema = z.strictObject({
  swarm_id: id,
  profile_id: id.optional(),
  domain: id,
  complexity: z.enum(["S", "M", "L", "XL"]),
  deliverables: z.array(z.strictObject({ id, description: z.string(), acceptance: strings })),
  teams: z.array(z.strictObject({
    team_id: id, name: z.string().optional(), lead_title: id, lead_model: id.optional(), mandate: id,
    specialists: z.array(z.strictObject({
      role_id: id, title: z.string().optional(), count: z.int().positive(), model: id.optional(),
      task_seeds: strings.optional(),
    })).min(1),
    consumes: strings, produces: strings, optional: z.boolean().optional(),
    owns: strings.optional(), does_not_own: strings.optional(),
    like: id.optional(), after: strings.optional(),
  })).min(1),
  contracts: z.array(z.strictObject({
    contract_id: id, from_team: id, to_team: id, artifact: id, format: id,
    fields: z.array(z.strictObject({
      name: id, type: id, required: z.boolean().optional(), description: z.string().optional(),
    })).optional(),
    conventions: dictionary.optional(), due_phase: z.int().nonnegative().optional(), version: z.int().positive().optional(),
  })),
  integration_order: strings,
  gates: z.array(z.strictObject({
    gate_id: id, teams: z.array(id).min(1).optional(), owner: z.enum(["orchestrator", "team_lead"]), criteria: strings,
    requires_human: z.boolean().optional(),
    phase: z.enum(["INIT", "CLASSIFY", "PLAN", "CONTRACT", "SPAWN", "EXECUTE", "REVIEW",
      "INTEGRATE", "FINAL_GATE", "DELIVER", "TERMINATED"]).optional(),
    check: gateCheckSchema.optional(),
    rubric: z.array(z.strictObject({
      name: id, max: z.int().positive().optional(), threshold: count.optional(),
    })).min(1).max(32).optional(),
  })),
  style_guide: dictionary,
  adaptation_notes: strings.optional(),
});

/** Every structural problem, addressed by field path. Empty when the shape is valid. */
export function planIssues(plan: unknown): string[] {
  const result = planSchema.safeParse(plan);
  if (!result.success) return issuePaths(result.error);
  return result.data.gates.flatMap(g => {
    if (!g.rubric) return [];
    if (g.check || g.requires_human) return [`Gate ${g.gate_id} must separate rubric, check and human approval.`];
    if (new Set(g.rubric.map(c => c.name)).size !== g.rubric.length ||
        g.rubric.some(c => c.max === undefined ? c.threshold !== undefined : c.threshold === undefined || c.threshold > c.max)) {
      return [`Gate ${g.gate_id} requires unique rubric names and a threshold within each score range.`];
    }
    return [];
  });
}

export function issuePaths(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const at = issue.path.reduce<string>(
      (acc, key) => typeof key === "number" ? `${acc}[${key}]` : acc ? `${acc}.${String(key)}` : String(key), "");
    return `${at || "plan"}: ${issue.message}`;
  });
}

export const planJsonSchema = z.toJSONSchema(planSchema, { target: "draft-7" });
