import { randomUUID } from "node:crypto";
import { boundedReason, runAutonomousSwarm, type AutonomyOptions, type AutonomyResult } from "./autonomy.js";
import { checkpointBaseDir, checkpointName, type SwarmCoordinator } from "./coordinator.js";
import { getAutonomyState, getCoordinatorInternals } from "./autonomy-runtime.js";

export interface JobLimits {
  concurrency?: number;
  maxPending?: number;
  retention?: number;
  deadlineMs?: number;
}

type State = "queued" | "running" | "cancelling" | "cancelled" | "timed_out" | "completed" | "failed";
interface Job {
  id: string;
  created: string;
  finished?: string;
  status: State;
  controller: AbortController;
  timer?: NodeJS.Timeout;
  swarmId?: string;
  eventStart: number;
  eventEnd?: number;
  savedEvents?: { event_id: string; type: string; timestamp: string }[];
  checkpoint?: string;
  finishedPhase?: AutonomyResult["phase"];
  options?: AutonomyOptions;
  result?: Pick<AutonomyResult, "status" | "phase" | "total_model_calls" | "calls_by_tier" | "tasks" | "topology" | "decision_retries" | "minimum_gate_trust" | "delivered" | "partial">;
  /** Redacted and bounded. Covers runs that failed before producing a result. */
  failureReason?: string;
  stopReason?: "cancelled" | "timed_out";
}

function bounded(value: number, name: string) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2 ** 31 - 1) throw new Error("Invalid job " + name);
  return value;
}

/** Why a run was rejected, without host paths. Node filesystem messages contain them. */
function rejection(e: NodeJS.ErrnoException): string {
  if (e.syscall) return `The run could not start: a file operation failed (${e.code}).`;
  return boundedReason(e.message.replaceAll(checkpointBaseDir(), "the checkpoint directory").replace(/ on host "[^"]*"/, ""));
}

/** Per-MCP-server job handles, never global. Continuation ownership spans queued
 * and running work, including synchronous requests. Job handles are ephemeral;
 * only coordinator checkpoints survive a process restart. */
export class AutonomousJobs {
  private readonly records = new Map<string, Job>();
  private readonly pending: Job[] = [];
  private readonly owners: Set<string>;
  private readonly limits: Required<JobLimits>;
  private running = 0;
  private closed = false;
  constructor(private readonly coordinator: SwarmCoordinator, limits: JobLimits = {}) {
    this.owners = getCoordinatorInternals(coordinator).autonomousOwners;
    this.limits = {
      concurrency: bounded(limits.concurrency ?? 4, "concurrency"),
      maxPending: bounded(limits.maxPending ?? 32, "queue limit"),
      retention: bounded(limits.retention ?? 128, "retention"),
      deadlineMs: bounded(limits.deadlineMs ?? 3600000, "deadline"),
    };
  }

  private claim(id: string) {
    this.coordinator.getSwarm(id);
    if (this.owners.has(id)) throw new Error("Autonomous run already active for this swarm");
    this.owners.add(id);
  }

  async foreground(options: AutonomyOptions, progress?: (count: number, phase: string) => Promise<void>) {
    if (this.closed) throw new Error("Job manager closed");
    let id = options.swarm_id;
    if (id) this.claim(id);
    let last = -1;
    const notify = () => {
      if (!id || !progress) return;
      const sw = this.coordinator.getSwarm(id);
      if (last === sw.events.length) return;
      last = sw.events.length;
      void progress(last, sw.phase).catch(() => {});
    };
    const timer = progress ? setInterval(notify, 500).unref() : undefined;
    try {
      return await runAutonomousSwarm(this.coordinator, {
        ...options,
        onSwarm: (assigned) => {
          if (!id) this.claim(assigned);
          id = assigned;
          notify();
        },
      });
    } finally {
      clearInterval(timer);
      if (id) this.owners.delete(id);
      notify();
    }
  }

  enqueue(options: AutonomyOptions, timeoutMs?: number) {
    if (this.closed) throw new Error("Job manager closed");
    if (Boolean(options.request) === Boolean(options.swarm_id)) throw new Error("Provide exactly one of request or swarm_id");
    if (options.request && !options.init?.specialist_model && !(options.init?.models && options.init?.model_bindings)) {
      throw new Error("New background runs require specialist_model or models and model_bindings");
    }
    if (this.pending.length >= this.limits.maxPending) throw new Error("Background job queue full");
    const ms = Math.min(this.limits.deadlineMs, bounded(timeoutMs ?? this.limits.deadlineMs, "timeout"));
    if (options.swarm_id) this.claim(options.swarm_id);
    const job: Job = {
      id: randomUUID(), created: new Date().toISOString(), status: "queued",
      controller: new AbortController(), options, swarmId: options.swarm_id,
      eventStart: options.swarm_id ? this.coordinator.getSwarm(options.swarm_id).events.length : 0,
    };
    this.records.set(job.id, job);
    job.timer = setTimeout(() => this.stop(job, "timed_out"), ms).unref();
    this.pending.push(job);
    this.pump();
    return this.status(job.id);
  }

  private pump() {
    while (!this.closed && this.pending.length && this.running < this.limits.concurrency) {
      const job = this.pending.shift()!;
      this.running++;
      job.status = "running";
      void this.run(job).finally(() => {
        this.running--;
        this.finish(job);
        this.pump();
      });
    }
  }

  private async run(job: Job) {
    const options = job.options!;
    delete job.options;
    try {
      const result = await runAutonomousSwarm(this.coordinator, {
        ...options, abort: job.controller.signal,
        onSwarm: (id) => {
          if (!job.swarmId) this.claim(id);
          job.swarmId = id;
        },
      });
      const { status, phase, total_model_calls, calls_by_tier, tasks, topology } = result;
      job.result = { status, phase, total_model_calls, calls_by_tier, tasks, topology,
        delivered: result.delivered, partial: result.partial,
        decision_retries: result.decision_retries, minimum_gate_trust: result.minimum_gate_trust };
      if (result.failure_reason) {
        // Job status stays free of model and provider text. The full reason is one call away.
        const summary = getAutonomyState(this.coordinator.getSwarm(result.swarm_id))?.failure_summary ?? `The run ended with status ${status}.`;
        job.failureReason = `${summary} Call swarm_status with this swarm_id for the full reason.`;
      }
      job.status = status === "delivered" ? "completed" : job.stopReason ?? (status === "failed" ? "failed" : "completed");
    } catch (e) {
      // A run rejected before it starts has no swarm resource to inspect, so
      // this is the only explanation the caller gets.
      job.failureReason = rejection(e as NodeJS.ErrnoException);
      job.status = job.stopReason ?? "failed";
    }
  }

  private finish(job: Job) {
    clearTimeout(job.timer);
    delete job.options;
    job.finished = new Date().toISOString();
    if (job.swarmId) {
      const sw = this.coordinator.getSwarm(job.swarmId);
      job.eventEnd = sw.events.length;
      job.savedEvents = sw.events.slice(job.eventStart).map(({ event_id, type, timestamp }) => ({ event_id, type, timestamp }));
      if (sw.checkpoint_path) job.checkpoint = checkpointName(sw.checkpoint_path);
      job.finishedPhase = sw.phase;
      this.owners.delete(job.swarmId);
    }
    // Completion order can differ from submission order.
    this.records.delete(job.id);
    this.records.set(job.id, job);
    const finished = [...this.records.values()].filter(j => j.finished);
    for (const old of finished.slice(0, -this.limits.retention)) this.records.delete(old.id);
  }

  private get(id: string) {
    const job = this.records.get(id);
    if (!job) throw new Error("Unknown or expired background job");
    return job;
  }

  status(id: string, cursor = 0, limit = 50) {
    const job = this.get(id);
    const sw = !job.finished && job.swarmId ? this.coordinator.getSwarm(job.swarmId) : undefined;
    const events = job.savedEvents ?? sw?.events ?? [];
    const available = Math.max(0, (job.eventEnd ?? events.length) - job.eventStart);
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > available || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("Invalid background event cursor or page size");
    }
    const start = (job.savedEvents ? 0 : job.eventStart) + cursor;
    const page = events.slice(start, start + Math.min(limit, available - cursor)).map(({ type, timestamp, event_id }) => ({ event_id, type, timestamp }));
    return {
      job_id: job.id, swarm_id: job.swarmId, status: job.status,
      created_at: job.created, finished_at: job.finished, phase: job.result?.phase ?? job.finishedPhase ?? sw?.phase,
      events: page, next_cursor: cursor + page.length, has_more: cursor + page.length < available,
      failure_reason: job.failureReason ?? null,
      checkpoint_path: sw?.checkpoint_path ? checkpointName(sw.checkpoint_path) : job.checkpoint ?? null,
      result: job.result,
    };
  }

  cancel(id: string) {
    this.stop(this.get(id), "cancelled");
    return this.status(id);
  }

  private stop(job: Job, reason: "cancelled" | "timed_out") {
    if (job.finished || job.stopReason) return;
    job.stopReason = reason;
    job.controller.abort();
    if (job.status === "queued") {
      this.pending.splice(this.pending.indexOf(job), 1);
      job.status = reason;
      this.finish(job);
    } else if (job.status === "running") job.status = "cancelling";
  }

  close() {
    this.closed = true;
    for (const job of [...this.records.values()]) this.stop(job, "cancelled");
  }
}
