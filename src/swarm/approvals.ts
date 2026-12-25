import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AcceptanceGate, GateResult, SwarmRecord } from "../types.js";
import { redactData } from "../security.js";

export const purpose = "building-blocks/human-approval/v1";
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
}
export const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");

type Keys = Map<string, { name: string; key: KeyObject }>;
export function approvers(config = process.env.BUILDING_BLOCKS_APPROVERS): Keys {
  const keys: Keys = new Map();
  if (config === undefined) return keys;
  try {
    const names = new Set<string>();
    for (const entry of config.split(",")) {
      const parts = /^([a-zA-Z][\w.-]{0,31}):([A-Za-z0-9+/]{59}=)$/.exec(entry);
      if (!parts) throw Error();
      const [, name, encoded] = parts;
      const key = createPublicKey({ key: Buffer.from(encoded, "base64"), format: "der", type: "spki" });
      const id = digest(encoded);
      if (key.asymmetricKeyType !== "ed25519" || key.export({ format: "der", type: "spki" }).toString("base64") !== encoded ||
          names.has(name) || keys.has(id)) throw Error();
      names.add(name);
      keys.set(id, { name, key });
    }
  } catch {
    throw Error("Invalid BUILDING_BLOCKS_APPROVERS. Expected unique name:base64-Ed25519-SPKI entries separated by commas.");
  }
  return keys;
}

// Operator policy never comes from a swarm, tool argument or checkpoint.
const trusted = new WeakMap<SwarmRecord, Keys>();
export function bindApprovers(sw: SwarmRecord, keys: Keys) {
  if (keys.size) trusted.set(sw, keys);
}
export const secured = (sw: SwarmRecord) => trusted.has(sw);

function snapshot(sw: SwarmRecord) {
  // Checks rerun on continuation. Their output and clocks change even when the
  // result is the same, so only the result itself is signed.
  const evidence = Object.fromEntries(Object.entries(sw.gate_evidence ?? {}).map(([id, { checked_at, duration_ms, output_excerpt, ...result }]) => [id, result]));
  const accepted = Object.entries(sw.tasks).filter(([, t]) => t.status === "accepted")
    .map(([id, t]) => ({ id, task_id: t.task_id, team: t.team_id, role: t.specialist_role, spec: t.spec,
      version: t.artifact_version, deliverable: t.envelope?.deliverable, produced_by: t.produced_by }));
  const state = sw.blackboard.kv.autonomy as { change_review?: { replacements?: unknown } } | undefined;
  // Redacted like a checkpoint, so the approver signs what the file shows and
  // the signature still matches after a restart.
  return redactData({ accepted, artifacts: sw.artifacts, evidence, workspace_revision: sw.workspace_revision,
    replacements: (state?.change_review ?? sw.change_review)?.replacements });
}

function subject(sw: SwarmRecord, gate: AcceptanceGate, work: unknown) {
  return { purpose, swarm_id: sw.swarm_id, gate_id: gate.gate_id, gate: redactData(gate), work_hash: digest(work) };
}

export function requestApproval(sw: SwarmRecord, gate: AcceptanceGate): string {
  const work = snapshot(sw);
  const body = subject(sw, gate, work);
  const dir = sw.checkpoint_path ? path.dirname(sw.checkpoint_path) :
    path.resolve(process.env.BUILDING_BLOCKS_CHECKPOINT_DIR || ".building-blocks-checkpoints");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const active = sw.approval_challenges?.[gate.gate_id];
  if (active && /^[a-f0-9]{48}$/.test(active.nonce) && active.expires > Date.now() && active.digest === digest(body)) {
    const file = path.join(dir, "approval-" + active.nonce + ".json");
    try {
      if (readFileSync(file, "utf8") === canonical({ ...body, nonce: active.nonce, expires: active.expires, work })) return file;
    } catch { /* Replace a missing request with a fresh challenge. */ }
  }
  const nonce = randomBytes(24).toString("hex");
  const expires = Date.now() + 86400000;
  const file = path.join(dir, "approval-" + nonce + ".json");
  writeFileSync(file, canonical({ ...body, nonce, expires, work }), { flag: "wx", mode: 0o600 });
  (sw.approval_challenges ??= {})[gate.gate_id] = { nonce, expires, digest: digest(body) };
  return file;
}

export function verified(sw: SwarmRecord, gate: AcceptanceGate, result?: Pick<GateResult, "passed" | "signed_decision">) {
  const challenge = sw.approval_challenges?.[gate.gate_id];
  const proof = result?.signed_decision;
  if (!challenge || typeof proof !== "string" || typeof result?.passed !== "boolean") return;
  // A finished run keeps an approval that was signed in time.
  if (!sw.final && challenge.expires <= Date.now()) return;
  const parts = /^([a-f0-9]{64})\.(\d{13})\.([a-f0-9]{128})$/.exec(proof);
  if (!parts) return;
  const [, fingerprint, time, signature] = parts;
  if (Number(time) >= challenge.expires) return;
  const signer = trusted.get(sw)?.get(fingerprint);
  const body = subject(sw, gate, snapshot(sw));
  if (!signer || challenge.digest !== digest(body)) return;
  const { nonce, expires } = challenge;
  const message = canonical({ ...body, nonce, expires, passed: result.passed, time });
  if (verify(null, Buffer.from(message), signer.key, Buffer.from(signature, "hex"))) {
    return { name: signer.name, fingerprint, signed_at: new Date(Number(time)).toISOString() };
  }
}
