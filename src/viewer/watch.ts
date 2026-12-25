import fs from "node:fs";
import path from "node:path";
import { checkpointOwned } from "../swarm/checkpoint-store.js";
import { replayCheckpoint } from "../swarm/checkpoint-replay.js";
import type { SwarmRecord } from "../types.js";

const POLL_MS = 1500;
const MAX_WATCHED = 16;
const MAX_BYTES = 256 * 1024 * 1024;

/**
 * Follows swarms that another building-blocks process runs, by reading their
 * checkpoint files. Read-only: it takes no lock and writes nothing.
 */
export class WatchedRuns {
  private readonly runs = new Map<string, SwarmRecord>();
  private readonly files = new Map<string, { id: string; seen: string; running: boolean; replaced?: boolean; taken: (id: string) => boolean }>();
  private timer?: NodeJS.Timeout;
  private busy = false;
  private closed = false;

  constructor(private readonly onChange: (id: string) => void, private readonly pollMs = POLL_MS) {}

  has(id: string): boolean { return this.runs.has(id); }
  get(id: string): SwarmRecord { return this.runs.get(id)!; }
  ids(): string[] { return [...this.runs.keys()]; }

  /** `taken` says whether this server runs that swarm itself. */
  async add(file: string, taken: (id: string) => boolean): Promise<SwarmRecord> {
    // Opening a network path would send this account's Windows credentials to that host.
    if (/^[\\/]{2}/.test(file)) throw new Error("checkpoint_path must be on this computer.");
    if (!path.isAbsolute(file) || !file.toLowerCase().endsWith(".json")) throw new Error("checkpoint_path must be an absolute path to a .json checkpoint.");
    const target = path.resolve(file);
    const checkRoom = () => {
      if (!this.files.has(target) && this.files.size >= MAX_WATCHED) throw new Error(`Up to ${MAX_WATCHED} checkpoints can be watched.`);
    };
    checkRoom();
    const { run, seen } = await read(target);
    if (this.closed) throw new Error("The server is shutting down.");
    if (taken(run.swarm_id)) throw new Error("This server runs that swarm itself. Use swarm_status for its viewer link.");
    const other = [...this.files].find(([name, entry]) => entry.id === run.swarm_id && name !== target);
    if (other) this.files.delete(other[0]);
    checkRoom();
    const before = this.files.get(target);
    if (before && before.id !== run.swarm_id) this.runs.delete(before.id);
    const running = checkpointOwned(target);
    this.files.set(target, { id: run.swarm_id, seen, running, taken });
    this.runs.set(run.swarm_id, { ...run, not_running: !running } as SwarmRecord);
    this.onChange(run.swarm_id);
    this.timer ??= setInterval(() => void this.poll(), this.pollMs).unref();
    return run;
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    this.files.clear();
    this.runs.clear();
  }

  private async poll(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const [file, entry] of [...this.files]) {
        // This server resumed the swarm, so its own record is shown from now on.
        if (entry.taken(entry.id)) {
          if (this.files.get(file) === entry) { this.files.delete(file); this.runs.delete(entry.id); }
          continue;
        }
        try {
          // Being written, or gone. The last state stays, but its process can still have ended.
          const next = await read(file, entry.seen).catch(() => undefined), running = checkpointOwned(file);
          if ((!next && running === entry.running) || this.files.get(file) !== entry) continue;
          entry.running = running;
          if (next) {
            entry.seen = next.seen;
            entry.replaced = next.run.swarm_id !== entry.id;
          }
          // When the file now holds another swarm, the one that was asked for stays, as no longer running.
          const run = next && !entry.replaced ? next.run : this.runs.get(entry.id)!;
          this.runs.set(entry.id, { ...run, not_running: !running || entry.replaced } as SwarmRecord);
          this.onChange(entry.id);
        } catch { /* The next poll tries again. */ }
      }
    } finally { this.busy = false; }
  }
}

async function read(file: string): Promise<{ run: SwarmRecord; seen: string }>;
async function read(file: string, seen: string): Promise<{ run: SwarmRecord; seen: string } | undefined>;
async function read(file: string, seen?: string) {
  let stat: fs.Stats;
  try { stat = await fs.promises.stat(file); } catch { throw new Error("No checkpoint can be read at that path."); }
  if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("That path is not a checkpoint this viewer can read.");
  const now = `${stat.size}:${stat.mtimeMs}`;
  if (now === seen) return undefined;
  let run: Partial<SwarmRecord> | null;
  // The parser quotes the file in its error, so leave that out.
  try { run = replayCheckpoint(await fs.promises.readFile(file, "utf8")) as Partial<SwarmRecord> | null; } catch { throw new Error("That file is not a complete checkpoint."); }
  const object = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);
  if (!run || typeof run.swarm_id !== "string" || !/^[\w-]{1,100}$/.test(run.swarm_id) || typeof run.request !== "string" || !object(run.config) || !object(run.teams) || !object(run.tasks) ||
      !Array.isArray(run.blackboard?.messages) || !object(run.blackboard?.kv) || !Array.isArray(run.events) || !Array.isArray(run.call_logs)) {
    throw new Error("That file is not a swarm checkpoint.");
  }
  return { run: run as SwarmRecord, seen: now };
}
