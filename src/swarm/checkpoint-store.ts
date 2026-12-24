/**
 * Local checkpoint ownership and orphan-temp hygiene for initSwarm/resumeSwarm
 * and every subsequent checkpoint writer.
 *
 * Ownership is a per-checkpoint lock file (`<checkpoint>.lock`) arbitrated by
 * exclusive (O_EXCL) creation. Holder liveness is probed with process.kill(pid,
 * 0), which is meaningful only on the local machine: this is single-host
 * protection, NOT a distributed lock (pid namespaces and filesystem semantics
 * differ across machines; no network-filesystem guarantees are made).
 *
 * Each acquisition returns a fresh token. Writers compare it against the lock
 * record so a superseded coordinator (same-pid takeover by a fresh server, or
 * stale-lock reclaim) can no longer write, while intentional same-process
 * recovery still works. Same-process re-acquire takes the lock over; a lock
 * left by a dead process is reclaimed through a steal mutex so that concurrent
 * reclaimers still produce exactly one owner.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface CheckpointLockRecord {
  pid: number;
  hostname: string;
  token: string;
  acquired_at: string;
}

export function checkpointLockPath(safePath: string): string {
  return `${safePath}.lock`;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but is owned by another user.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function syncSleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readLock(lockPath: string): CheckpointLockRecord | undefined {
  try {
    const rec = JSON.parse(fs.readFileSync(lockPath, "utf-8")) as Partial<CheckpointLockRecord>;
    if (typeof rec.pid !== "number" || typeof rec.token !== "string") return undefined;
    return rec as CheckpointLockRecord;
  } catch {
    return undefined;
  }
}

/**
 * Read a lock, tolerating the microsecond window where a live writer has
 * created the file (O_EXCL) but not finished writing its record. Only a record
 * that stays unreadable past the grace window is treated as stale/corrupt.
 */
function readLockStable(lockPath: string): CheckpointLockRecord | undefined {
  for (let i = 0; i < 5; i++) {
    const rec = readLock(lockPath);
    if (rec) return rec;
    if (!fs.existsSync(lockPath)) return undefined;
    syncSleep(10);
  }
  return readLock(lockPath);
}

function writeLockRecord(lockPath: string, record: CheckpointLockRecord): void {
  // Atomic so a crash can never leave a half-written lock that another
  // process would treat as stale while this process is still alive.
  const tmp = `${lockPath}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(record), "utf-8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, lockPath);
}

function createLockExclusive(lockPath: string, record: CheckpointLockRecord): boolean {
  let fd: number;
  try {
    fd = fs.openSync(lockPath, "wx", 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
  try {
    fs.writeFileSync(fd, JSON.stringify(record), "utf-8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

function lockedError(safePath: string, holder: CheckpointLockRecord | undefined): Error {
  const who = holder ? `live process ${holder.pid} on host "${holder.hostname}"` : "another process";
  return new Error(
    `Checkpoint "${safePath}" is locked by ${who}. Only one process may own a checkpoint at a time ` +
      `(local single-owner lock); retry after that process exits.`
  );
}

/**
 * Acquire single-owner ownership of a checkpoint (initializer or resumer).
 * Throws when a live foreign process owns it. A same-process holder (fresh
 * server recovery handoff) is taken over; a dead holder's stale lock is
 * reclaimed. Must be called before any read-for-recovery or mutation so a
 * rejected acquire has no side effects. Returns the ownership token: writers
 * verify it before writing, and releaseCheckpointLock relinquishes it on
 * failure without ever removing a newer owner's lock.
 */
export function acquireCheckpointLock(safePath: string): string {
  const token = takeCheckpointLock(safePath);
  issuedTokens.add(token);
  return token;
}

/** Tokens handed out by this process. A lock with our PID but another token predates a restart. */
const issuedTokens = new Set<string>();

/** The lock to put back if a takeover within this process is abandoned. */
export function heldCheckpointLock(safePath: string): CheckpointLockRecord | undefined {
  const holder = readCheckpointLock(safePath);
  return holder?.pid === process.pid && issuedTokens.has(holder.token) ? holder : undefined;
}

/** Undo an acquire: return the lock to its previous holder in this process, or release it. */
export function abandonCheckpointLock(safePath: string, token: string, previous: CheckpointLockRecord | undefined): void {
  if (!previous) releaseCheckpointLock(safePath, token);
  else if (readCheckpointLock(safePath)?.token === token) writeLockRecord(checkpointLockPath(safePath), previous);
}

function takeCheckpointLock(safePath: string): string {
  const lockPath = checkpointLockPath(safePath);
  const record: CheckpointLockRecord = {
    pid: process.pid,
    hostname: os.hostname(),
    token: crypto.randomUUID(),
    acquired_at: new Date().toISOString(),
  };
  const deadline = Date.now() + 5000;
  for (;;) {
    if (createLockExclusive(lockPath, record)) return record.token;

    const holder = readLockStable(lockPath);
    if (holder && holder.pid === process.pid) {
      writeLockRecord(lockPath, record);
      return record.token;
    }
    if (holder && pidAlive(holder.pid)) throw lockedError(safePath, holder);

    // Stale (dead holder) or corrupt lock. Serialize reclaimers behind an
    // O_EXCL steal mutex so only one process ever removes the old lock.
    const mutexPath = `${lockPath}.steal`;
    let mutexFd: number;
    try {
      mutexFd = fs.openSync(mutexPath, "wx", 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const stealer = readLockStable(mutexPath);
      if (stealer && pidAlive(stealer.pid)) {
        if (Date.now() >= deadline) {
          throw new Error(`Checkpoint "${safePath}" lock contention: another process is reclaiming a stale lock; timed out waiting.`);
        }
        syncSleep(10);
        continue;
      }
      // Dead stealer (or corrupt mutex): clear it and retry.
      try {
        fs.unlinkSync(mutexPath);
      } catch {
        // Another reclaimer cleared it first.
      }
      continue;
    }
    try {
      fs.writeFileSync(mutexFd, JSON.stringify({ pid: process.pid, token: record.token }), "utf-8");
      fs.fsyncSync(mutexFd);
    } finally {
      fs.closeSync(mutexFd);
    }
    try {
      // Re-check under the mutex: the holder may have changed since the read
      // above. A live owner never removes its own lock, so unlinking here can
      // only ever remove a stale/corrupt lock, never a live owner's.
      const current = readLockStable(lockPath);
      if (current && current.pid === process.pid) {
        writeLockRecord(lockPath, record);
        return record.token;
      }
      if (current && pidAlive(current.pid)) throw lockedError(safePath, current);
      try {
        fs.unlinkSync(lockPath);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      if (createLockExclusive(lockPath, record)) return record.token;
      // A fresh acquirer won the create race after the stale removal.
      throw lockedError(safePath, readLockStable(lockPath));
    } finally {
      try {
        fs.unlinkSync(mutexPath);
      } catch {
        // Best effort: a leftover mutex is itself reclaimable by pid liveness.
      }
    }
  }
}

/**
 * Read the current ownership record of a checkpoint, tolerating the brief
 * window where a live acquirer has created the lock but not finished writing
 * it. Returns undefined when no readable lock exists.
 */
export function readCheckpointLock(safePath: string): CheckpointLockRecord | undefined {
  return readLockStable(checkpointLockPath(safePath));
}

/** Whether a process still owns this checkpoint. One on another machine counts as running, because it can't be checked from here. */
export function checkpointOwned(safePath: string): boolean {
  const holder = readLock(checkpointLockPath(safePath));
  return holder !== undefined && (holder.hostname !== os.hostname() || pidAlive(holder.pid));
}

/**
 * Relinquish ownership acquired by this process (e.g. after a failed
 * validation). Removes the lock only while the token still matches, so a
 * release can never remove a newer owner's lock. Best effort: never throws.
 * Returns whether the lock was removed.
 */
export function releaseCheckpointLock(safePath: string, token: string): boolean {
  const lockPath = checkpointLockPath(safePath);
  const rec = readLock(lockPath);
  if (!rec || rec.token !== token) return false;
  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove orphaned checkpoint temp files (`<basename>.tmp-<pid>-<uuid8>`) left
 * by crashed writers of THIS checkpoint only. A temp whose writer pid is still
 * alive (and is not us) is left untouched, as is anything not matching the
 * writer's exact name format. Best effort: cleanup never fails a resume.
 * Returns the removed file names.
 */
export function cleanupOrphanCheckpointTemps(safePath: string): string[] {
  const dir = path.dirname(safePath);
  const prefix = `${path.basename(safePath)}.tmp-`;
  const removed: string[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const m = /^(\d+)-[0-9a-f]{8}$/.exec(name.slice(prefix.length));
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid !== process.pid && pidAlive(pid)) continue;
    try {
      fs.rmSync(path.join(dir, name), { force: true });
      removed.push(name);
    } catch {
      // A concurrent writer or a non-file entry: leave it alone.
    }
  }
  return removed;
}
