import type { AcceptanceGate, FinalDeliverable } from "../types.js";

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
    if (definitions.has(id)) throw new Error(`Duplicate gate_id in plan: ${id}`);
    definitions.set(id, gate);
  }
  if (!Array.isArray(results)) throw new Error("Expected a gate_results array.");
  const evidence = new Map<string, Evidence>();
  for (const result of results) {
    const id = result?.gate_id;
    const gate = definitions.get(id);
    if (!gate) throw new Error(`Unknown gate_id: ${id}`);
    if (humanOnly && !gate.requires_human) throw new Error(`Gate ${id} does not require human approval.`);
    if (evidence.has(id)) throw new Error(`Duplicate gate_id in results: ${id}`);
    if (typeof result.passed !== "boolean" || (result.notes !== undefined && typeof result.notes !== "string")) {
      throw new Error(`Invalid gate result for ${id}.`);
    }
    evidence.set(id, result);
  }
  return evidence;
}
