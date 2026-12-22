import type { ModelEntry, ProducedBy, SwarmConfig, TaskRecord } from "../types.js";
import type { ModelRouter } from "../routing/router.js";

export class ReviewUnavailable extends Error {}

function modelKey(entry: ModelEntry) {
  return JSON.stringify([entry.provider, entry.model?.trim().toLowerCase()]);
}

// Aliases of one provider/model share any explicit mapping. Conflicts fail closed.
export function family(config: SwarmConfig, alias: string): string | null {
  const entry = config.models[alias];
  if (!entry) return null;
  const key = modelKey(entry);
  const overrides = new Set(Object.values(config.models)
    .filter(e => modelKey(e) === key && e.family !== undefined)
    .map(e => e.family!.trim().toLowerCase()));
  if (overrides.size) return overrides.size === 1 ? [...overrides][0] || null : null;
  if (["inherit", "openai_compatible"].includes(entry.provider)) return null;
  const stem = entry.model?.trim().toLowerCase().match(/^[a-z]+/)?.[0];
  return stem && stem !== "unknown" ? `${entry.provider}:${stem}` : null;
}

export function recordAuthor(config: SwarmConfig, task: TaskRecord, result: ProducedBy) {
  const { alias } = result;
  (task.authors ??= []).push({
    agent_id: task.agent_id, alias, family: family(config, alias), model_key: modelKey(config.models[alias]),
  });
}

export function checkReviewer(task: TaskRecord, reviewer: string) {
  if (!reviewer || task.agent_id === reviewer || task.authors?.some(a => a.agent_id === reviewer)) {
    throw new ReviewUnavailable(`An author cannot review task ${task.task_id}.`);
  }
}

function distinct(config: SwarmConfig, task: TaskRecord, alias: string) {
  const name = family(config, alias);
  const authors = task.authors;
  return Boolean(name && authors?.length && authors.at(-1)?.alias === task.produced_by?.alias &&
    authors.every(a => a.family && a.family !== name && a.model_key && a.model_key !== modelKey(config.models[alias])));
}

export function reviewAliases(config: SwarmConfig, router: ModelRouter, task?: TaskRecord) {
  const pool = config.model_selection === "assisted" ? router.getApprovedPool(config) : Object.keys(config.models);
  return pool.filter(alias => {
    const entry = config.models[alias];
    if ((config.privacy?.default_private || task?.spec.private) && !entry.tags?.includes("private")) return false;
    if (config.model_selection === "assisted") {
      const ceiling = config.budgets?.cost_ceiling;
      const rate = config.budgets?.cost_units?.[alias];
      const estimate = rate ? rate.in * 1.3 + rate.out * 0.7 : (entry.cost_tier ?? 1) * 0.25;
      if (ceiling && estimate > ceiling) return false;
    }
    return task ? distinct(config, task, alias) : Boolean(family(config, alias));
  });
}

export function canReview(config: SwarmConfig, router: ModelRouter) {
  const reviewers = reviewAliases(config, router);
  return Object.keys(config.models).some(alias => {
    if (config.privacy?.default_private && !config.models[alias].tags?.includes("private")) return false;
    const author = family(config, alias);
    return author && reviewers.some(other => family(config, other) !== author);
  });
}

export function reviewEvidence(config: SwarmConfig, task: TaskRecord, reviewer: string, runtime?: ProducedBy) {
  checkReviewer(task, reviewer);
  if (config.review_policy === "different_family" && (!runtime || !distinct(config, task, runtime.alias))) {
    throw new ReviewUnavailable("different_family requires a runtime review by an independent model family.");
  }
  return {
    reviewer, identity: runtime ? "runtime" as const : "asserted" as const,
    model_alias: runtime?.alias ?? null, family: runtime ? family(config, runtime.alias) : null,
    independent: Boolean(runtime),
  };
}

export function verifyAcceptedReview(config: SwarmConfig, task: TaskRecord) {
  if (config.review_policy !== "different_family" || task.status !== "accepted") return;
  const last = task.reviews.at(-1);
  if (last?.identity !== "runtime" || !last.independent || last.verdict !== "accept" ||
      !last.model_alias || !last.family || last.family !== family(config, last.model_alias) ||
      !distinct(config, task, last.model_alias)) {
    throw new Error(`Missing independent review for accepted task ${task.task_id}.`);
  }
  checkReviewer(task, last.reviewer);
}
