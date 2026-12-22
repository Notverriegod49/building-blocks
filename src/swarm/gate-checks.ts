import { reportSchema } from "./plan-schema.js";
import { evaluateSuite } from "./suite.js";
import type { AcceptanceGate, GateCheck, GateEvidence, SwarmRecord } from "../types.js";
import { redactSecrets } from "../security.js";
import type { CommandResult } from "../tools/command.js";
import { publicError, relativeSegments, sha256, type ExecutionRuntime, type Workspace } from "../tools/workspace.js";

/** Changes whenever specialist work could have changed what a check would find. */
export function workFingerprint(sw: SwarmRecord): string {
  const accepted = Object.values(sw.artifacts ?? {}).map((a) => `${a.task_id}@${a.version}`).sort();
  return sha256(JSON.stringify([sw.workspace_revision ?? 0, accepted]));
}

/** Evidence counts only for the same check against the same work. */
export function freshEvidence(sw: SwarmRecord, gate: AcceptanceGate): GateEvidence | undefined {
  const evidence = Object.hasOwn(sw.gate_evidence ?? {}, gate.gate_id) ? sw.gate_evidence![gate.gate_id] : undefined;
  return evidence && evidence.fingerprint === workFingerprint(sw) &&
    JSON.stringify(evidence.check) === JSON.stringify(gate.check) ? evidence : undefined;
}

export function describeEvidence(evidence: GateEvidence | undefined): string {
  return evidence?.summary ?? "The gate check has not run against the current work.";
}

/** Problems that would stop a check from ever running. */
export function checkProblem(check: GateCheck, sw: SwarmRecord, runtime?: ExecutionRuntime): string | undefined {
  if (!sw.execution) return "it has a check, but this swarm has no execution workspace";
  if (!runtime) return "it has a check, but execution is not enabled on this server, or needs authorizing again after a resume";
  if (check.type === "command") {
    if (check.report !== undefined) {
      if (!reportSchema.safeParse(check.report).success) return "invalid suite report or thresholds";
      try { if (!relativeSegments(check.report.path).length) return "report path must name a file"; }
      catch (e) { return publicError(e); }
    }
    return Object.hasOwn(runtime.commands, check.command) ? undefined
      : `command "${check.command}" is not configured (available: ${Object.keys(runtime.commands).join(", ") || "none"})`;
  }
  try {
    return relativeSegments(check.path).length ? undefined : "path must name a file";
  } catch (e) {
    return (e as Error).message;
  }
}

type CheckedGate = AcceptanceGate & { check: GateCheck };
const MAX_PASSES = 3;

/**
 * Run a plan's checks as one batch that holds the workspace throughout, so
 * every result describes the same final files:
 * - Commands run first, and file checks read what the commands left behind.
 * - With several commands, a later one can undo what an earlier one verified.
 *   The set repeats until no command in a full pass changes a file.
 */
export async function runChecks(
  sw: SwarmRecord, gates: CheckedGate[], runtime: ExecutionRuntime | undefined, signal: AbortSignal
): Promise<Record<string, GateEvidence>> {
  const evidence = Object.create(null) as Record<string, GateEvidence>;
  let fingerprint = workFingerprint(sw);
  const record = (gate: CheckedGate, passed: boolean, summary: string, extra: Partial<GateEvidence> = {}) => {
    evidence[gate.gate_id] = { gate_id: gate.gate_id, check: structuredClone(gate.check), fingerprint, checked_at: new Date().toISOString(),
      duration_ms: 0, passed, summary: redactSecrets(summary), ...extra };
  };
  const runnable = gates.filter((gate) => {
    const problem = checkProblem(gate.check, sw, runtime);
    if (problem) record(gate, false, `Check could not run: ${problem}.`);
    return !problem;
  });
  if (!runnable.length) return evidence;
  try {
    const ws = runtime!.workspace(sw.execution!.workspace);
    await ws.exclusive(async () => {
      // Take the fingerprint once queued writes have landed.
      fingerprint = workFingerprint(sw);
      const { results, reports, unstable } = await runCommands(ws, runnable, signal);
      for (const gate of runnable) {
        const { check } = gate;
        if (check.type === "file") { recordFile(gate, check); continue; }
        const r = results.get(check.command);
        if (!r) { record(gate, false, `Command "${check.command}" did not run because an earlier check failed.`); continue; }
        const report = reports.get(gate.gate_id);
        const problem = unstable ?? report?.problem;
        record(gate, r.ok && !problem, `Command "${check.command}" ${r.error ?? `exited with code ${r.exit_code}.`}${problem ? ` ${problem}` : ""}`,
          { ...(report?.suite && { suite: report.suite }), exit_code: r.exit_code, output_excerpt: r.output.slice(-4000), duration_ms: r.duration_ms });
      }
      function recordFile(gate: CheckedGate, check: Extract<GateCheck, { type: "file" }>) {
        try {
          const file = ws.readForCheck(check.path);
          const extra = { sha256: file.sha256 };
          if (check.contains !== undefined && !file.text.includes(check.contains)) {
            return record(gate, false, `"${check.path}" does not contain the required text.`, extra);
          }
          if (check.json) {
            try { JSON.parse(file.text); }
            catch { return record(gate, false, `"${check.path}" is not valid JSON.`, extra); }
          }
          record(gate, true, `"${check.path}" passed.`, extra);
        } catch (e) {
          record(gate, false, publicError(e));
        }
      }
    });
  } catch (e) {
    for (const gate of runnable) record(gate, false, publicError(e));
  }
  return evidence;
}

type ReportResult = { suite?: GateEvidence["suite"]; problem?: string };

async function runCommands(ws: Workspace, gates: CheckedGate[], signal: AbortSignal) {
  const names = new Set(gates.flatMap(g => g.check.type === "command" ? [g.check.command] : []));
  const reports = new Map<string, ReportResult>();
  const results = new Map<string, CommandResult>();
  const unreliable = (why: string) => ({ results, reports, unstable: `The result can't be relied on, because ${why}` });
  const moving = "the check commands keep changing the workspace. Combine them into one command.";
  for (let pass = 1; ; pass++) {
    // Compare after every command: a change that a later command reverts would
    // otherwise go unnoticed, although the commands between them saw it.
    let changed = false;
    try {
      const before = names.size > 1 ? await ws.snapshot() : undefined;
      for (const name of names) {
        // Capture around each invocation, including stabilization passes. A
        // later command must never supply the report for an earlier check.
        const pending = gates.flatMap(({ gate_id, check }) => {
          if (check.type !== "command" || check.command !== name || !check.report) return [];
          try {
            return [{ gate_id, report: check.report, version: ws.reportVersion(check.report.path) }];
          } catch (e) {
            reports.set(gate_id, { problem: publicError(e) });
            return [];
          }
        });
        const started = BigInt(Date.now()) * 1_000_000n;
        const result = await ws.run(name, signal);
        for (const { gate_id, report, version } of pending) {
          try {
            const file = ws.readForCheck(report.path);
            const current = ws.reportVersion(report.path);
            if (current === undefined || current === version || current < started) {
              throw new Error("Stale suite report (not written during this command).");
            }
            reports.set(gate_id, evaluateSuite(file.text, report));
          } catch (e) {
            reports.set(gate_id, { problem: publicError(e) });
          }
        }
        results.set(name, result);
        if (signal.aborted || result.still_running) return unreliable("the checks stopped early.");
        if (before !== undefined && !changed) changed = before !== await ws.snapshot();
      }
    } catch (e) {
      return unreliable(`the workspace could not be compared: ${publicError(e)} Combine the checks into one command.`);
    }
    if (!changed) return { results, reports, unstable: undefined };
    // A failure settles the batch, but passes from a changing pass prove nothing.
    if (pass === MAX_PASSES || [...results.values()].some((r) => !r.ok)) return unreliable(moving);
  }
}
