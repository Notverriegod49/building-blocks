import { isUtf8 } from "node:buffer";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { checkpointSnapshot, sameSecrets } from "../security.js";
import type { SwarmRecord } from "../types.js";
import { MAX_RATIO, replayCheckpoint, type Change } from "./checkpoint-replay.js";

const MIN_BASE = 32 * 1024;
type Tree = Record<string, any>;
interface Cursor {
  stamp?: string;
  baseBytes: number;
  bytes: number;
  digest: string;
  sequence: number;
  snapshot: Tree;
}
const active = new WeakMap<SwarmRecord, Cursor>();
const hash = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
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

/** Called under the resume lock. Never modify files during validation. */
export function readCheckpoint(base: string): unknown {
  let raw: Buffer;
  try {
    raw = fs.readFileSync(base);
  } catch (e) {
    throw new Error(`Cannot read checkpoint "${base}": ${(e as Error).message}`);
  }
  // Decoding a malformed complete line with replacement characters would
  // change the bytes used by the hash. A torn UTF-8 tail is harmless.
  if (!isUtf8(raw.subarray(0, raw.lastIndexOf(10) + 1))) throw new Error("Invalid checkpoint UTF-8");
  try {
    return replayCheckpoint(raw.toString(), hash);
  } catch (e) {
    if (e instanceof SyntaxError) throw new Error(`Checkpoint "${base}" is not valid JSON.`);
    throw e;
  }
}

/** Undefined unless this is a plain file that is safe to append to. */
function stamp(file: string): string | undefined {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1n) return undefined;
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(":");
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

/**
 * Windows refuses to replace a file while another program, such as the viewer,
 * a backup or a virus scanner, has it open. Wait up to about a second.
 */
function replaceFile(from: string, to: string): void {
  for (let wait = 5; ; wait *= 2) {
    try {
      return fs.renameSync(from, to);
    } catch (e) {
      if (wait > 640 || !["EPERM", "EACCES", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "")) {
        try { fs.unlinkSync(from); } catch { /* Swept on the next resume. */ }
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}

function syncDirectory(base: string): void {
  if (process.platform === "win32") return;
  const fd = fs.openSync(path.dirname(base), "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function saveCheckpoint(base: string, sw: SwarmRecord): void {
  const autonomy = sw.blackboard.kv.autonomy as { status?: string } | undefined;
  const portable = sw.final || (autonomy?.status && autonomy.status !== "running");
  const cursor = active.get(sw);
  const snapshot = checkpointSnapshot(sw, cursor?.snapshot) as Tree;
  if (cursor) {
    // If the file was edited, replaced or deleted, records can't follow it.
    // The lock is still ours and the state is complete, so write a new base.
    const intact = cursor.stamp !== undefined && stamp(base) === cursor.stamp;
    // A failed write might have left a partial or even a complete frame.
    // Never append behind it, even if the caller catches the failure.
    active.delete(sw);
    // A secret set since then may be in the file already, and a record that removes it would repeat it. Write a new base.
    if (intact && !portable && sameSecrets(cursor.snapshot)) {
      const changes: Change[] = [];
      diff(cursor.snapshot, snapshot, [], changes);
      const body = JSON.stringify([cursor.sequence + 1, changes]);
      const digest = hash(cursor.digest + body);
      const line = digest + body + "\n";
      const bytes = cursor.bytes + Buffer.byteLength(line);
      if (bytes <= MAX_RATIO * cursor.baseBytes && changes.every(([keys]) => keys.length)) {
        durableWrite(base, line, true);
        active.set(sw, { ...cursor, stamp: stamp(base), bytes, digest, sequence: cursor.sequence + 1, snapshot });
        return;
      }
    }
  }

  const serialized = JSON.stringify(snapshot);
  const baseBytes = Buffer.byteLength(serialized);
  const incremental = !portable && baseBytes >= MIN_BASE;
  const tmp = base + ".tmp-" + process.pid + "-" + crypto.randomUUID().slice(0, 8);
  durableWrite(tmp, incremental ? serialized + "\n" : serialized);
  replaceFile(tmp, base);
  syncDirectory(base);
  if (incremental) {
    active.set(sw, { stamp: stamp(base), baseBytes, bytes: 0, digest: hash(serialized), sequence: 0, snapshot });
  }
}
