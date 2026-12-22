import { redactSecrets } from "../security.js";
import { InvalidDecision } from "../decision-errors.js";
import type { AcceptanceGate, FinalDeliverable, GatePolicy } from "../types.js";

type Evidence = FinalDeliverable["gate_results"][number];

/** Validate the whole batch before recording any decision or applying merge side effects. */
export function indexGateResults(
  gates: AcceptanceGate[],
  results: Evidence[] = [],
  humanOnly = false
): ReadonlyMap<string, Evidence> {
  if (!Array.isArray(gates)) throw new Error("Expected a gates array.");
  const definitions = new Map<string, AcceptanceGate>();
  for (const gate of gates) {
    const id = gate?.gate_id;
    // Human decisions are persisted in a plain object indexed by gate ID.
    if (typeof id !== "string" || !id.trim() || Object.hasOwn(Object.prototype, id)) {
      throw new Error("Invalid gate_id in plan.");
    }
    if (definitions.has(id)) throw new InvalidDecision(`Duplicate gate_id in plan: ${id}`);
    definitions.set(id, gate);
  }
  if (!Array.isArray(results)) throw new Error("Expected a gate_results array.");
  const evidence = new Map<string, Evidence>();
  for (const result of results) {
    const id = result?.gate_id;
    const gate = definitions.get(id);
    if (!gate) throw new InvalidDecision(`Unknown gate_id: ${id}`);
    if (humanOnly && !gate.requires_human) throw new Error(`Gate ${id} does not require human approval.`);
    if (evidence.has(id)) throw new InvalidDecision(`Duplicate gate_id in results: ${id}`);
    if (typeof result.passed !== "boolean" || (result.notes !== undefined && typeof result.notes !== "string")) {
      throw new Error(`Invalid gate result for ${id}.`);
    }
    evidence.set(id, result);
  }
  return evidence;
}

export function trustProblems(policy: GatePolicy | undefined, gates: AcceptanceGate[], results?: Evidence[]): string[] {
  if (!policy) return [];
  if (!gates.length) return [`minimum_gate_trust=${policy} requires at least one gate.`];
  const problems: string[] = [];
  for (const gate of gates) {
    const result = results?.find(r => r.gate_id === gate.gate_id);
    const executable = !gate.rubric && gate.check && (!results || result?.evidence?.passed);
    const human = !gate.rubric && policy === "executable_or_human" && gate.requires_human && !gate.check &&
      (!results || result?.trust === "human_asserted" || result?.trust === "human_verified");
    if (!executable && !human) problems.push(`Gate "${gate.gate_id}" does not satisfy minimum_gate_trust=${policy}.`);
  }
  return problems;
}

/** Never accept a judge's overall verdict. Match by name, independent of order. */
export function scoreRubric(gate: AcceptanceGate, entries: Evidence["scores"], trust: "model_asserted" | "host_asserted"): Evidence {
  const criteria = gate.rubric!;
  if (!Array.isArray(entries) || entries.length !== criteria.length) throw new InvalidDecision("Expected one score per criterion.");
  const pending = new Map(criteria.map(c => [c.name, c]));
  const failed: string[] = [];
  const scores = entries.map(entry => {
    const c = pending.get(entry?.name);
    if (!c) throw new InvalidDecision("Unknown or duplicate rubric criterion.");
    pending.delete(c.name);
    const { value, reason } = entry;
    if (typeof reason !== "string" || !reason.trim()) throw new InvalidDecision("Each criterion needs a reason.");
    if (c.max === undefined) {
      if (typeof value !== "boolean") throw new InvalidDecision("Expected a boolean for " + c.name);
      if (!value) failed.push(c.name);
    } else {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > c.max) {
        throw new InvalidDecision("Score out of range for " + c.name);
      }
      if (value < c.threshold!) failed.push(c.name);
    }
    return { name: c.name, value, reason: redactSecrets(reason).slice(0, 500) };
  });
  return { gate_id: gate.gate_id, passed: !failed.length, trust, scores,
    notes: failed.length ? "Failed criteria: " + failed.join(", ") : "All rubric criteria passed." };
}
