import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { checkpointSnapshot } from "../security.js";
import type { SwarmRecord } from "../types.js";

// Schema 3 is a storage envelope only. Its payload is the usual schema 2 record.
const MIN_BASE = 32 * 1024;
const MAX_RATIO = 4;
type Tree = Record<string, any>;
type Change = [string[]] | [string[], unknown]; // delete or set
interface Cursor {
  file: string;
  baseBytes: number;
  bytes: number;
  digest: string;
  sequence: number;
  snapshot: Tree;
}
const active = new WeakMap<SwarmRecord, Cursor>();
const retired = new WeakMap<object, string>();
const hash = (text: string | Buffer) => crypto.createHash("sha256").update(text).digest("hex");
const reserved = new Set(["__proto__", "constructor", "prototype"]);
function hasReservedKey(value: Tree): boolean {
  return Object.hasOwn(value, "__proto__") || Object.hasOwn(value, "constructor") || Object.hasOwn(value, "prototype");
}

function diff(a: any, b: any, keys: string[], changes: Change[]): void {
  if (a === b) return;
  if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    if (Array.isArray(a)) {
      if (a.length <= b.length) {
        for (let i = 0; i < b.length; i++) {
          if (i < a.length && a[i] === b[i]) continue;
          keys.push(String(i));
          if (i >= a.length) changes.push([keys.slice(), b[i] ?? null]);
          else diff(a[i], b[i] ?? null, keys, changes);
          keys.pop();
        }
        return;
      }
    } else if (!hasReservedKey(a) && !hasReservedKey(b)) {
      // A reserved key can travel inside a JSON value, never as a path segment.
      for (const key in a) if (!Object.hasOwn(b, key)) changes.push([[...keys, key]]);
      for (const key in b) {
        if (a[key] === b[key]) continue;
        keys.push(key);
        diff(a[key], b[key], keys, changes);
        keys.pop();
      }
      return;
    }
  }
  changes.push([keys.slice(), b]);
}

function apply(root: Tree, change: Change): void {
  const invalid = new Error("Invalid checkpoint journal patch");
  if (!Array.isArray(change) || ![1, 2].includes(change.length)) throw invalid;
  const keys = change[0];
  if (!Array.isArray(keys) || !keys.length) throw invalid;
  let node = root;
  for (const [i, key] of keys.entries()) {
    if (typeof key !== "string" || reserved.has(key) || !node || typeof node !== "object") throw invalid;
    if (Array.isArray(node) && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) > node.length)) throw invalid;
    if (i < keys.length - 1) {
      if (!Object.hasOwn(node, key)) throw invalid;
      node = (node as Tree)[key];
    } else if (change.length === 2) (node as Tree)[key] = change[1];
    else {
      if (Array.isArray(node) || !Object.hasOwn(node, key)) throw invalid;
      delete node[key];
    }
  }
}

function checkFile(file: string, max: number): number {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) throw new Error("Unsafe or oversized checkpoint journal");
  return stat.size;
}

/** Called under the resume lock. Never repair a tail or modify files during validation. */
export function readCheckpoint(base: string): unknown {
  let raw: Buffer;
  try {
    raw = fs.readFileSync(base);
  } catch (e) {
    throw new Error(`Cannot read checkpoint "${base}": ${(e as Error).message}`);
  }
  let envelope: Tree;
  try {
    envelope = JSON.parse(raw.toString());
  } catch {
    throw new Error(`Checkpoint "${base}" is not valid JSON.`);
  }
  if (envelope?.schema_version !== 3) return envelope;
  const { generation, state } = envelope;
  if (typeof generation !== "string" || !/^[a-f0-9]{32}$/.test(generation) || !state || typeof state !== "object") {
    throw new Error("Invalid or newer than supported checkpoint journal format");
  }
  const file = base + ".journal-" + generation;
  let data: Buffer;
  try {
    checkFile(file, MAX_RATIO * raw.length);
    data = fs.readFileSync(file);
  } catch (e) {
    throw new Error(`Cannot read required checkpoint journal. Keep both files together. ${(e as Error).message}`);
  }
  let digest = hash(raw);
  if (data.subarray(0, 65).toString() !== digest + "\n") throw new Error("Checkpoint journal does not match base");
  let sequence = 0;
  for (let start = 65; start < data.length;) {
    const end = data.indexOf(10, start);
    if (end < 0) break; // Only an unterminated last frame can be discarded.
    const line = data.subarray(start, end);
    const body = line.subarray(64);
    digest = crypto.createHash("sha256").update(digest).update(body).digest("hex");
    if (line.subarray(0, 64).toString() !== digest) throw new Error(`Corrupt checkpoint journal checksum at record ${sequence + 1}`);
    const [number, changes] = JSON.parse(body.toString());
    if (number !== ++sequence || !Array.isArray(changes)) throw new Error("Invalid checkpoint journal sequence");
    for (const change of changes) apply(state, change);
    start = end + 1;
  }
  retired.set(state, file); // First successful save after resume always publishes a fresh base.
  return state;
}

function durableWrite(file: string, content: string, append = false): void {
  const fd = fs.openSync(file, append ? fs.constants.O_APPEND | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0) : "wx", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function syncDirectory(base: string): void {
  if (process.platform === "win32") return;
  const fd = fs.openSync(path.dirname(base), "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function saveCheckpoint(base: string, sw: SwarmRecord): void {
  const snapshot = checkpointSnapshot(sw) as Tree;
  const autonomy = sw.blackboard.kv.autonomy as { status?: string } | undefined;
  const portable = sw.final || (autonomy?.status && autonomy.status !== "running");
  const cursor = active.get(sw);
  if (cursor) {
    if (fs.statSync(base).size !== cursor.baseBytes || checkFile(cursor.file, cursor.bytes) !== cursor.bytes) {
      throw new Error("Checkpoint files changed during run. Resume before writing.");
    }
    // A failed write might have left a partial or even a complete frame.
    // Never append behind it, even if the caller catches the failure.
    active.delete(sw);
    retired.set(sw, cursor.file);
    if (!portable) {
      const changes: Change[] = [];
      diff(cursor.snapshot, snapshot, [], changes);
      const body = JSON.stringify([cursor.sequence + 1, changes]);
      const digest = hash(cursor.digest + body);
      const line = digest + body + "\n";
      const bytes = cursor.bytes + Buffer.byteLength(line);
      if (bytes <= MAX_RATIO * cursor.baseBytes && changes.every(([keys]) => keys.length)) {
        durableWrite(cursor.file, line, true);
        active.set(sw, { ...cursor, bytes, digest, sequence: cursor.sequence + 1, snapshot });
        retired.delete(sw);
        return;
      }
    }
  }

  let serialized = JSON.stringify(snapshot);
  let next: Cursor | undefined;
  if (!portable && Buffer.byteLength(serialized) >= MIN_BASE) {
    // The new journal must already be durable when the rename makes it reachable.
    const generation = crypto.randomBytes(16).toString("hex");
    const file = base + ".journal-" + generation;
    serialized = `{"schema_version":3,"generation":"${generation}","state":${serialized}}`;
    const digest = hash(serialized);
    durableWrite(file, digest + "\n");
    syncDirectory(base);
    next = { file, baseBytes: Buffer.byteLength(serialized), bytes: 65, digest, sequence: 0, snapshot };
  }
  const tmp = base + ".tmp-" + process.pid + "-" + crypto.randomUUID().slice(0, 8);
  durableWrite(tmp, serialized);
  fs.renameSync(tmp, base);
  syncDirectory(base);
  if (next) active.set(sw, next);
  const old = retired.get(sw);
  if (old) {
    try { fs.unlinkSync(old); } catch { /* Unreferenced generations are harmless. */ }
    retired.delete(sw);
  }
}
