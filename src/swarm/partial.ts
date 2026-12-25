import type { ArtifactRecord, SwarmRecord } from "../types.js";
import { artifactRef } from "../tools/specialist-tools.js";
import { getAutonomyState } from "./autonomy-runtime.js";
import { freshEvidence, workFingerprint } from "./gate-checks.js";
import { secured, verified as verifyApproval } from "./approvals.js";
import { trustProblems } from "./gates.js";

export interface PartialDelivery {
  teams: Array<{ team_id: string; artifacts: ArtifactRecord[] }>;
  missing: Array<{ team_id: string; reason: string }>;
}

// Compute from current records on every read. A saved list of eligible teams
// would outlive gate evidence, rework requests and interrupted-task recovery.
export function deliveryState(sw: SwarmRecord) {
  const delivered = sw.final?.status === "delivered";
  const plan = sw.blackboard.plan;
  const state = getAutonomyState(sw), review = state?.change_review ?? sw.change_review;
  const empty = { delivered, partial: false, partial_delivery: undefined };
  if (!sw.config.partial_delivery || delivered || !plan || (!sw.final && state?.status !== "awaiting_human")) return empty;

  const results = state?.last_gate_results ?? sw.final?.gate_results ?? [];
  const failures = new Map<string, string[]>();
  const policy = sw.config.minimum_gate_trust;
  const fingerprint = state && workFingerprint(sw);
  for (const gate of plan.gates) {
    const problems = trustProblems(policy, [gate], results);
    const result = results.find(r => r.gate_id === gate.gate_id);
    if (!result?.passed || sw.failed_gate_results?.some(r => r.gate_id === gate.gate_id) ||
        (gate.check && !freshEvidence(sw, gate)?.passed) ||
        (gate.requires_human && secured(sw) && !verifyApproval(sw, gate, result)) ||
        (state && gate.requires_human && !state.human_gates[gate.gate_id]?.passed) ||
        (state && state.gate_fingerprint !== fingerprint)) {
      problems.push(`Gate ${gate.gate_id} failed, pending or unverified.`);
    }
    if (problems.length) failures.set(gate.gate_id, problems);
  }

  const missing = new Map<string, string>();
  const upstream = new Map<string, Set<string>>();
  const artifacts = new Map<string, ArtifactRecord[]>();
  for (const { team_id: id } of plan.teams) {
    const team = sw.teams[id];
    const tasks = Object.values(sw.tasks).filter(t => t.team_id === id);
    const deps = new Set([...plan.contracts, ...Object.values(sw.blackboard.contracts)]
      .filter(c => c.to_team === id).map(c => c.from_team));
    upstream.set(id, deps);
    const accepted: ArtifactRecord[] = [];
    artifacts.set(id, accepted);
    if (!team || !tasks.length || tasks.length !== team.tasks.length ||
        new Set(team.tasks).size !== tasks.length || team.tasks.some(key => sw.tasks[key]?.team_id !== id)) {
      missing.set(id, "Missing team work.");
    }
    if (state?.pending_rework?.includes(id) || state?.rework_requests?.some(r => r.team_id === id &&
        (!r.task_ids.length || r.task_ids.some(key => sw.tasks[key]?.status !== "accepted")))) missing.set(id, "Outstanding rework.");
    for (const [i, entry] of (state?.lead_plans[id] ?? []).entries()) {
      const key = state?.lead_task_ids[id]?.[i];
      const task = key && sw.tasks[key];
      if (!task || task.team_id !== id || task.spec.objective !== entry.objective ||
          task.specialist_role !== entry.specialist_role) missing.set(id, `Unverified lead task ${i}.`);
    }
    for (const task of tasks) {
      const art = sw.artifacts?.[task.task_id];
      if (task.status !== "accepted" || task.interrupted_at || !art || art.team_id !== id ||
          art.swarm_id !== sw.swarm_id || art.task_id !== task.task_id || art.version !== task.artifact_version || art.deliverable == null) {
        missing.set(id, `Task ${task.task_id} is ${task.interrupted_at ? "interrupted" : task.status === "accepted" ? "unverified" : task.status}.`);
        continue;
      }
      const replacement = review?.replacements[task.task_id];
      if (!replacement || sw.tasks[replacement]?.status !== "accepted") accepted.push(art);
      if (review?.findings.some(f => f.task_id === task.task_id && f.severity !== "minor")) {
        missing.set(id, "Blocking change review findings remain.");
      }
      for (const key of task.spec.depends_on ?? []) {
        const source = sw.tasks[key];
        if (source?.status !== "accepted") missing.set(id, `Unverified dependency ${key}.`);
        else if (source.team_id !== id) deps.add(source.team_id);
      }
      const refs = JSON.stringify(task.spec.inputs ?? {}).match(/sha256:[0-9a-f]{64}/g) ?? [];
      for (const ref of refs) {
        const source = Object.values(sw.artifacts ?? {}).find(a => (a.content_ref ?? artifactRef(a.deliverable)) === ref);
        if (!source) missing.set(id, "Unverified artifact reference.");
        else if (source.team_id !== id) deps.add(source.team_id);
      }
    }
    const problems = plan.gates.length
      ? plan.gates.flatMap(g => !g.teams || g.teams.includes(id) ? failures.get(g.gate_id) ?? [] : [])
      : trustProblems(policy, [], results);
    if (problems.length) missing.set(id, [missing.get(id), ...problems].filter(Boolean).join(" "));
  }

  // Admit only after all predecessors. Unknown teams and cycles stay out.
  const verified = new Set<string>();
  let prior: number;
  do {
    prior = verified.size;
    for (const [id, deps] of upstream) {
      if (!missing.has(id) && [...deps].every(dep => verified.has(dep))) verified.add(id);
    }
  } while (verified.size > prior);
  for (const [id, deps] of upstream) {
    if (!verified.has(id) && !missing.has(id)) missing.set(id, `Unverified upstream: ${[...deps].filter(d => !verified.has(d)).join(", ")}.`);
  }
  const partial_delivery: PartialDelivery = {
    teams: [...verified].map(team_id => ({ team_id, artifacts: artifacts.get(team_id)! })),
    missing: [...missing].map(([team_id, reason]) => ({ team_id, reason })),
  };
  return { delivered, partial: verified.size > 0, partial_delivery };
}
