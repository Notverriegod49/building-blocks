import { InvalidDecision } from "../decision-errors.js";
import { redactSecrets } from "../security.js";
import { sha256 } from "../tools/workspace.js";
import type { JSONSchema, SwarmRecord, TaskRecord } from "../types.js";
import { getAutonomyState, getCoordinatorInternals } from "./autonomy-runtime.js";
import { FINDINGS, passes, report, reviewBasis, reviewChange, reviewerId, ReviewPending, type ChangeReview, type Finding, type OpenReview, type Pass } from "./change-review.js";
import type { SwarmCoordinator } from "./coordinator.js";
import { checkReviewer, reviewAliases } from "./review.js";

export interface ReviewChangeParams {
  swarm_id: string;
  passes?: Pass[];
  reviewer_model?: string;
  review_id?: string;
  reviewer?: string;
  findings?: Array<Omit<Finding, "pass" | "task_id">>;
  confirmed?: number[];
}

/** One call at a time per swarm, so two answers can't overwrite each other. */
const queues = new WeakMap<SwarmRecord, Promise<unknown>>();
const ATTEMPTS = 3;
/** More open reviews than anyone hands out at once only fill the orchestrator's context. */
const LISTED = 24;

/**
 * Combined review for a swarm that the host drives. The server splits the
 * accepted work, writes each reviewer's brief and checks every answer. It calls
 * the reviewers itself when it can reach a model for them. Otherwise it leaves
 * the briefs open, and the orchestrator gives them to its own subagents.
 */
export function reviewAcceptedWork(coordinator: SwarmCoordinator, params: ReviewChangeParams): Promise<Record<string, unknown>> {
  coordinator.assertManualMutation(params.swarm_id);
  const sw = coordinator.getSwarm(params.swarm_id);
  const turn = (queues.get(sw) ?? Promise.resolve()).then(() => run(coordinator, params));
  queues.set(sw, turn.catch(() => undefined));
  return turn;
}

async function run(coordinator: SwarmCoordinator, params: ReviewChangeParams): Promise<Record<string, unknown>> {
  coordinator.assertManualMutation(params.swarm_id);
  const sw = coordinator.getSwarm(params.swarm_id), internals = getCoordinatorInternals(coordinator);
  const { review_id } = params;
  if (params.findings && params.confirmed) throw new Error("Send findings or confirmed, not both.");
  const answered = Boolean(params.findings || params.confirmed);
  if (answered && !review_id) throw new Error("An answer needs its review_id.");
  if (review_id && (params.passes || params.reviewer_model)) throw new Error("passes and reviewer_model belong to the call that starts the review.");
  if (Object.values(sw.tasks).some(t => t.status === "queued" || t.status === "running")) throw new Error("Tasks are still queued or running. Review the change when they are done.");
  if (!Object.values(sw.tasks).some(t => t.status === "accepted")) throw new Error("There is no accepted work to review yet. Accept tasks with swarm_review first.");
  if (review_id && !sw.change_review) throw new Error("No combined review has started. Call swarm_review_change with only swarm_id.");

  const alias = params.reviewer_model ?? sw.change_review?.model;
  if (alias && !sw.config.models[alias]) throw new Error(`Unknown reviewer_model "${alias}". Use a registered alias.`);
  const calls = canCall(coordinator, sw, alias);
  const strict = sw.config.review_policy === "different_family";
  if (!calls && strict) throw new Error("different_family needs a reviewer the server calls itself. Pass reviewer_model with a registered model of another family.");
  if (!calls && !sw.config.models.host?.tags?.includes("private") && (sw.config.privacy?.default_private || Object.values(sw.tasks).some(t => t.spec.private))) {
    throw new Error('This swarm has private work, so its code is not handed out. Pass reviewer_model with a registered model tagged "private".');
  }
  const workspace = coordinator.reviewWorkspace(sw);

  const state: ChangeReview = sw.change_review ??= { auto: true, passes: [...passes], cache: {}, findings: [], replacements: {}, skipped: [], omitted: 0, complete: false };
  if (params.passes && state.findings.some(f => f.pass === "all" && f.severity !== "minor")) {
    throw new Error("Fix the blocking findings of the current review first. Then choose passes.");
  }
  if (params.passes) { state.auto = false; delete state.round; }
  // A pass with unresolved findings stays, because only that pass can clear them.
  if (params.passes) state.passes = passes.filter(p => params.passes!.includes(p) || state.findings.some(f => f.pass === p && f.severity !== "minor"));
  if (params.reviewer_model) {
    state.model = params.reviewer_model;
    internals.refreshDisclosure(sw);
  }
  const basis = reviewBasis(sw), before = new Map((state.open ?? []).map(o => [o.review_id, o]));
  if (state.basis !== basis || params.passes) internals.emit(sw, "change_review_started", { passes: state.passes, auto: state.auto });
  // Set only at the end, so an interrupted call can't pass as a finished review.
  delete state.basis;
  const save = () => { if (!sw.final) { sw.updated_at = new Date().toISOString(); internals.checkpoint(sw); } };
  const by = params.reviewer && redactSecrets(params.reviewer).replace(/\s+/g, " ").trim().slice(0, 60);

  const open: OpenReview[] = [];
  let brief: { prompt: string; kind: OpenReview["kind"] } | undefined, used = false, refused = "";
  await reviewChange(sw, state, workspace, async (prompt, schema, key, authors, misquoted) => {
    if (sw.final) throw new Error("The swarm has stopped.");
    if (calls) return callReviewer(coordinator, sw, alias, prompt, schema, key, authors);
    const id = "rev_" + sha256(key + "\n" + prompt).slice(0, 12), kind = schema === FINDINGS ? "review" as const : "second_opinion" as const;
    const part = state.parts!.find(p => p.reviewer === reviewerId(key))!;
    const entry: OpenReview = { ...before.get(id), review_id: id, kind, pass: part.pass, files: part.files, reviewer: part.reviewer! };
    if (id === review_id && answered && !used) {
      const wrong = params.findings ? misquoted(params.findings as Finding[]) : [];
      if (kind === "review" ? !params.findings : !params.confirmed) refused = `Nothing was saved. Answer ${id} with ${kind === "review" ? "findings" : "confirmed"}.`;
      else if (wrong.length) refused = `Nothing was saved. The evidence of findings ${wrong.join(", ")} (counted from 0) is not in the named file. Copy it exactly from the file, or leave the finding out.`;
      else {
        used = state.outside = true;
        part.by = by || entry.by;
        return { findings: (params.findings ?? []) as Finding[], confirmed: params.confirmed ?? [] };
      }
    }
    if (id === review_id && !answered) {
      brief = { prompt, kind };
      Object.assign(entry, { taken_at: new Date().toISOString() }, by && { by });
    }
    open.push(entry);
    throw new ReviewPending();
  }, save);
  state.open = open;
  state.basis = basis;
  save();
  if (refused) throw new Error(refused);
  if (review_id && !used && !brief) {
    throw new Error(`Review ${review_id} is not open. It was answered, or the work changed. Call swarm_review_change with only swarm_id for the open ones.`);
  }
  if (brief) {
    return {
      review_id, kind: brief.kind,
      answer_with: brief.kind === "review"
        ? "Call swarm_review_change with this swarm_id, review_id, reviewer and findings. Send an empty list if there are none."
        : "Call swarm_review_change with this swarm_id, review_id, reviewer and confirmed.",
      brief: brief.prompt,
    };
  }
  const summary = report(state);
  if (!open.length) {
    internals.emit(sw, "change_review_finished", { parts: state.parts?.length ?? 0, blocking: summary.blocking_count,
      minor: summary.minor_count, omitted: state.omitted });
    save();
  }
  // A reviewer that hands in an answer doesn't need everyone else's findings.
  if (used) return { saved: true, open_count: open.length, blocking_count: summary.blocking_count, next: "Your review is done. The orchestrator continues with swarm_review_change." };
  return {
    swarm_id: sw.swarm_id, status: open.length ? "waiting_for_reviewers" : "done", reviewers: calls ? "server" : "yours",
    ...summary, open_count: open.length,
    open_reviews: open.slice(0, LISTED).map(({ review_id: id, kind, pass, files, by: name }) =>
      ({ review_id: id, kind, pass, files: files.slice(0, 5), more_files: Math.max(0, files.length - 5) || undefined, taken_by: name })),
    next: next(open, summary.blocking_count),
  };
}

function next(open: OpenReview[], blocking: number): string {
  if (open.length) {
    return "Give each open review to its own subagent, several at once. It calls swarm_review_change with swarm_id and review_id for its brief, then again with its answer. " +
      "If your subagents can't reach this server, fetch the brief yourself and pass it on. A second_opinion needs another reviewer than the one who reported the defect. " +
      "Then call swarm_review_change with only swarm_id, until no reviews are open.";
  }
  if (blocking) {
    return "Fix each blocking finding: swarm_dispatch with replaces set to the finding's task_id, then swarm_review the result. " +
      "Then call swarm_review_change again. Only changed work is reviewed again. swarm_merge refuses until nothing blocks.";
  }
  return "Nothing blocks. Call swarm_merge.";
}

/** Without a reachable model for the orchestrator's tier, the orchestrator is the connected app. */
function canCall(coordinator: SwarmCoordinator, sw: SwarmRecord, alias = sw.config.model_bindings.tiers.orchestrator ?? "host"): boolean {
  const { config } = sw;
  return config.models[alias] !== undefined && config.models[alias].provider !== "inherit" || coordinator.hostCanRun() ||
    Boolean(config.host_model_fallback || config.fallbacks?.[alias]?.length);
}

async function callReviewer(coordinator: SwarmCoordinator, sw: SwarmRecord, alias: string | undefined, prompt: string, schema: JSONSchema, key: string, authors: TaskRecord[]) {
  const internals = getCoordinatorInternals(coordinator), agent_id = reviewerId(key);
  for (const task of authors) checkReviewer(task, agent_id);
  const strict = sw.config.review_policy === "different_family";
  let allowed = strict ? authors.map(t => reviewAliases(sw.config, coordinator.router, t)).reduce((a, b) => a.filter(x => b.includes(x))) : undefined;
  // A named reviewer is a choice, so no other model steps in for it.
  if (alias) allowed = allowed ? allowed.filter(a => a === alias) : [alias];
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await coordinator.pipeline.execute({
        swarm_id: sw.swarm_id, config: sw.config, limits: sw.limits, budget: internals.budgets.get(sw.swarm_id)!,
        agent: { agent_id, tier: "orchestrator" }, abort: internals.toolSignal(sw),
        request: { system: "You are an independent code reviewer. Return only the requested JSON.",
          messages: [{ role: "user", content: [{ type: "text", text: prompt }] }], response_format: { type: "json", schema } },
        requirements: { needs_structured_output: true, private_only: authors.some(t => t.spec.private), review_aliases: allowed },
        callbacks: {
          inspectDecision: () => {},
          fallbackOnInvalid: attempt > 1,
          onEvent: (type, payload) => internals.emit(sw, type, payload),
          onLog: entry => sw.call_logs.push(entry),
          onActivity: internals.acting(sw, agent_id),
        },
      });
      return { findings: [], confirmed: [], ...result.parsed_json as object };
    } catch (error) {
      if (!(error instanceof InvalidDecision) || attempt >= ATTEMPTS) throw error;
    }
  }
}

/** The combined review of either kind of swarm. */
export const changeReviewOf = (sw: SwarmRecord): ChangeReview | undefined =>
  getAutonomyState(sw)?.change_review ?? sw.change_review;

/** Why a merge must wait for the reviewers, if it must. */
export function reviewProblem(sw: SwarmRecord): string | undefined {
  const auto = getAutonomyState(sw), review = auto ? auto.change_review : sw.change_review;
  if (!review) return undefined;
  if (review.findings.some(f => f.severity !== "minor")) return "Blocking change review findings remain.";
  if (auto) return undefined;
  if (!review.basis) return "The combined review stopped early or the swarm was resumed. Call swarm_review_change to finish it.";
  if (review.open?.length) return `The combined review isn't finished: ${review.open.length} still open. Call swarm_review_change.`;
  if (review.basis !== reviewBasis(sw)) return "Work was accepted after the combined review. Call swarm_review_change again.";
  return undefined;
}
