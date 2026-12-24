import type { ModelEntry, ProducedBy, SwarmConfig, TaskRecord } from "../types.js";
import { estimateModelCost, NoCapableModelError, type ModelRouter } from "../routing/router.js";

export const reviewPolicy = (policy: SwarmConfig["review_policy"]) => policy ?? "different_agent";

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
    .map(e => typeof e.family === "string" ? e.family.trim().toLowerCase() : ""));
  if (overrides.size) return overrides.size === 1 ? [...overrides][0] || null : null;
  if (["inherit", "openai_compatible"].includes(entry.provider)) return null;
  // One vendor is one family, whatever its models are called.
  if (entry.provider === "claude_code") return "anthropic";
  if (["openai", "anthropic", "google"].includes(entry.provider)) return entry.provider;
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
  const current = authors?.at(-1);
  return Boolean(name && authors && current && current.alias === task.produced_by?.alias && current.agent_id === task.agent_id &&
    authors.every(a => a.family && a.family !== name && a.model_key && a.model_key !== modelKey(config.models[alias])));
}

export function reviewAliases(config: SwarmConfig, router: ModelRouter, task?: TaskRecord) {
  const pool = config.model_selection === "assisted" ? router.getApprovedPool(config) : Object.keys(config.models);
  return pool.filter(alias => {
    const entry = config.models[alias];
    if ((config.privacy?.default_private || task?.spec.private) && !entry.tags?.includes("private")) return false;
    if (config.model_selection === "assisted") {
      const ceiling = config.budgets?.cost_ceiling;
      if (ceiling && estimateModelCost(config, alias) > ceiling) return false;
    }
    return task ? distinct(config, task, alias) : Boolean(family(config, alias));
  });
}

export function canReview(config: SwarmConfig, router: ModelRouter) {
  const reviewers = reviewAliases(config, router).filter(alias => {
    try {
      router.resolve(config, { tier: "team_lead" }, alias, { review_aliases: [alias] });
      return true;
    } catch (error) {
      if (error instanceof NoCapableModelError) return false;
      throw error;
    }
  });
  const bindings = config.model_bindings;
  const possible = new Set([
    ...reviewers, bindings.tiers.specialist, ...Object.values(bindings.roles ?? {}),
    ...Object.values(bindings.teams ?? {}).map(team => team.specialist),
    config.global_default, config.host_model_fallback,
  ]);
  for (const alias of [...possible]) {
    if (alias) for (const fallback of config.fallbacks?.[alias] ?? []) possible.add(fallback);
  }
  return [...possible].some(alias => {
    if (!alias || !config.models[alias]) return false;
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
    independent: Boolean(runtime && task.authors?.length),
    different_family: Boolean(runtime && distinct(config, task, runtime.alias)),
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
