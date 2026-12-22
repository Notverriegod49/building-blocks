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
    const executable = gate.check && (!results || (result?.trust === "executable" && result.evidence?.passed));
    const human = policy === "executable_or_human" && gate.requires_human && !gate.check &&
      (!results || result?.trust === "human_asserted");
    if (!executable && !human) problems.push(`Gate "${gate.gate_id}" does not satisfy minimum_gate_trust=${policy}.`);
  }
  return problems;
}
