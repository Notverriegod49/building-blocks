import crypto from "node:crypto";
import AjvModule from "ajv";
import type {
  BudgetSnapshot,
  CallContext,
  CallLogEntry,
  Capabilities,
  JSONSchema,
  ModelEntry,
  NormalizedError,
  NormalizedRequest,
  NormalizedResponse,
  ProducedBy,
  RetryPolicy,
  SwarmConfig,
  SwarmLimits,
  Tier,
  ToolCall,
  Usage,
  UsageBucket,
} from "../types.js";
import { SwarmAdapterError } from "../types.js";
import type { AdapterRegistry } from "../adapters/base.js";
import { estimateRequestTokens, stripCodeFencesAndExtractJson } from "../adapters/base.js";
import { applyPromptAdapter } from "../prompts/assembler.js";
import { DEFAULT_LIMITS, ModelRouter, NoCapableModelError, type AgentTarget, type ResolutionRequirements } from "./router.js";

const AjvCtor = (AjvModule as unknown as { default?: new (opts?: object) => AjvInstance }).default ??
  (AjvModule as unknown as new (opts?: object) => AjvInstance);

interface AjvValidateFn {
  (data: unknown): boolean;
  errors?: Array<{ instancePath?: string; message?: string }> | null;
}

interface AjvInstance {
  compile(schema: object): AjvValidateFn;
}

const ajv = new AjvCtor({ allErrors: true, strict: false });

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  max_attempts_per_model: 2,
  backoff_ms: [500, 2000],
  retry_on: ["timeout", "rate_limit", "server_error", "unknown"],
  switch_on: ["auth_error", "model_not_found", "context_exceeded", "capability_missing"],
};

class Semaphore {
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(private readonly max: number) {}

  async acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active += 1;
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) next();
  }
}

export class ConcurrencyScheduler {
  private locks = new Map<string, Semaphore>();

  async runWithLocks<T>(keysAndCaps: Array<{ key: string; max?: number }>, fn: () => Promise<T>): Promise<T> {
    const acquired: Semaphore[] = [];
    // Sort keys to prevent deadlock
    const sorted = [...keysAndCaps]
      .filter((k) => typeof k.max === "number" && k.max > 0)
      .sort((a, b) => a.key.localeCompare(b.key));

    try {
      for (const item of sorted) {
        let sem = this.locks.get(item.key);
        if (!sem) {
          sem = new Semaphore(item.max!);
          this.locks.set(item.key, sem);
        }
        await sem.acquire();
        acquired.push(sem);
      }
      return await fn();
    } finally {
      for (const sem of acquired.reverse()) {
        sem.release();
      }
    }
  }
}

export class BudgetTracker {
  private byAlias: Record<string, UsageBucket> = {};
  private byTeam: Record<string, UsageBucket> = {};
  private byTier: Record<string, UsageBucket> = {};
  private totalTokens = 0;
  private totalCost = 0;
  public warning80Triggered = false;
  public freeze95Triggered = false;

  private ensure(map: Record<string, UsageBucket>, key: string): UsageBucket {
    if (!map[key]) {
      map[key] = { input_tokens: 0, output_tokens: 0, total_tokens: 0, cost_units: 0, calls: 0, errors: 0, fallbacks: 0 };
    }
    return map[key];
  }

  computeCost(config: SwarmConfig, alias: string, usage: Usage): number {
    const rate = config.budgets?.cost_units?.[alias];
    if (rate) {
      return (usage.input_tokens / 1000) * rate.in + (usage.output_tokens / 1000) * rate.out;
    }
    const tier = config.models[alias]?.cost_tier ?? 1;
    return ((usage.input_tokens + usage.output_tokens) / 1000) * tier * 0.2;
  }

  record(
    config: SwarmConfig,
    alias: string,
    tier: Tier,
    teamId: string | undefined,
    usage: Usage,
    isError: boolean,
    isFallback: boolean
  ): { cost: number; crossed80: boolean; crossed95: boolean } {
    const cost = this.computeCost(config, alias, usage);
    const total = usage.input_tokens + usage.output_tokens;
    this.totalTokens += total;
    this.totalCost += cost;

    const addTo = (b: UsageBucket) => {
      b.input_tokens += usage.input_tokens;
      b.output_tokens += usage.output_tokens;
      b.total_tokens += total;
      b.cost_units = Number((b.cost_units + cost).toFixed(4));
      b.calls += 1;
      if (isError) b.errors += 1;
      if (isFallback) b.fallbacks += 1;
    };

    addTo(this.ensure(this.byAlias, alias));
    addTo(this.ensure(this.byTier, tier));
    if (teamId) addTo(this.ensure(this.byTeam, teamId));

    const snap = this.snapshot(config);
    const pct = Math.max(snap.token_pct, snap.cost_pct);
    let crossed80 = false;
    let crossed95 = false;
    if (pct >= 80 && !this.warning80Triggered) {
      this.warning80Triggered = true;
      crossed80 = true;
    }
    if (pct >= 95 && !this.freeze95Triggered) {
      this.freeze95Triggered = true;
      crossed95 = true;
    }
    return { cost: Number(cost.toFixed(4)), crossed80, crossed95 };
  }

  snapshot(config: SwarmConfig): BudgetSnapshot {
    const tokenLimit = config.budgets?.token_budget_total ?? config.limits?.token_budget_total ?? DEFAULT_LIMITS.token_budget_total;
    const costLimit = config.budgets?.cost_ceiling ?? 0;
    const tokenPct = tokenLimit > 0 ? Number(((this.totalTokens / tokenLimit) * 100).toFixed(2)) : 0;
    const costPct = costLimit > 0 ? Number(((this.totalCost / costLimit) * 100).toFixed(2)) : 0;
    return {
      total_tokens: this.totalTokens,
      token_budget_total: tokenLimit,
      token_pct: tokenPct,
      total_cost: Number(this.totalCost.toFixed(4)),
      cost_ceiling: costLimit,
      cost_pct: costPct,
      warning_80_triggered: this.warning80Triggered,
      freeze_95_triggered: this.freeze95Triggered,
      by_alias: structuredClone(this.byAlias),
      by_team: structuredClone(this.byTeam),
      by_tier: structuredClone(this.byTier),
    };
  }
}

export type ToolExecutor = (call: ToolCall) => Promise<unknown>;

export interface PipelineCallbacks {
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
  onLog?: (entry: CallLogEntry) => void;
  onFallback?: (info: { from: string; to: string; reason: string; agent_id: string; task_id?: string }) => void;
  onBudgetThreshold?: (level: 80 | 95, snapshot: BudgetSnapshot) => void;
  toolExecutor?: ToolExecutor;
}

export interface PipelineResult {
  response: NormalizedResponse;
  produced_by: ProducedBy;
  parsed_json?: unknown;
  strategy_used?: string;
}

export class CallPipeline {
  private scheduler = new ConcurrencyScheduler();
  private schemaCache = new Map<string, AjvValidateFn>();

  constructor(
    private adapters: AdapterRegistry,
    private router: ModelRouter
  ) {}

  private validateSchema(schema: JSONSchema, data: unknown): { ok: boolean; errors: string } {
    const key = JSON.stringify(schema);
    let fn = this.schemaCache.get(key);
    if (!fn) {
      if (this.schemaCache.size >= 200) {
        const oldest = this.schemaCache.keys().next().value;
        if (oldest !== undefined) this.schemaCache.delete(oldest);
      }
      fn = ajv.compile(schema);
      this.schemaCache.set(key, fn);
    }
    const ok = Boolean(fn(data));
    if (ok) return { ok: true, errors: "" };
    const errs = (fn.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`).join("; ");
    return { ok: false, errors: errs };
  }

  async execute(opts: {
    swarm_id: string;
    config: SwarmConfig;
    limits: SwarmLimits;
    budget: BudgetTracker;
    agent: AgentTarget & { agent_id: string };
    task_id?: string;
    task_model_override?: string;
    request: NormalizedRequest;
    requirements?: ResolutionRequirements;
    optional_work?: boolean;
    abort?: AbortSignal;
    callbacks?: PipelineCallbacks;
  }): Promise<PipelineResult> {
    const { config, limits, budget, agent, callbacks } = opts;
    const retryPolicy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...(config.retry ?? {}) };
    const traceId = `tr_${crypto.randomUUID().slice(0, 8)}`;

    // Check 95% freeze for optional work and 100% hard cap
    const preSnap = budget.snapshot(config);
    if (opts.optional_work && preSnap.freeze_95_triggered) {
      throw new SwarmAdapterError({
        code: "budget_exceeded",
        message: "Budget is at >=95%; optional work is frozen.",
        retryable: false,
      });
    }
    if (
      (preSnap.token_budget_total > 0 && preSnap.total_tokens >= preSnap.token_budget_total) ||
      (preSnap.cost_ceiling > 0 && preSnap.total_cost >= preSnap.cost_ceiling)
    ) {
      throw new SwarmAdapterError({
        code: "budget_exceeded",
        message: `Swarm budget exhausted (tokens ${preSnap.total_tokens}/${preSnap.token_budget_total}, cost ${preSnap.total_cost}/${preSnap.cost_ceiling}).`,
        retryable: false,
      });
    }

    const estTokens = estimateRequestTokens(opts.request);
    const reqs: ResolutionRequirements = {
      estimated_tokens: estTokens,
      max_output_tokens: opts.request.params?.max_tokens ?? 2048,
      needs_tools: Boolean(opts.request.tools && opts.request.tools.length > 0),
      needs_structured_output: opts.request.response_format?.type === "json",
      needs_vision:
        Boolean(opts.request.attachments?.length) ||
        opts.request.messages.some((m) => m.content.some((c) => c.type === "image")),
      ...(opts.requirements ?? {}),
    };

    const excluded = new Set<string>();
    let firstAlias: string | null = null;
    let firstCostTier: number | null = null;
    let lastError: NormalizedError | null = null;

    while (true) {
      let resolution;
      try {
        resolution = this.router.resolve(config, agent, opts.task_model_override, reqs, excluded);
      } catch (e) {
        if (e instanceof NoCapableModelError && lastError) {
          throw new SwarmAdapterError({
            code: lastError.code,
            message: `Fallback chain exhausted. Last error: ${lastError.message}`,
            retryable: false,
          });
        }
        throw e;
      }

      const alias = resolution.selected;
      const entry = config.models[alias]!;
      const adapter = this.adapters.get(entry.provider)!;
      const caps = adapter.capabilities(entry);

      if (firstAlias === null) {
        firstAlias = resolution.primary;
        firstCostTier = config.models[firstAlias]?.cost_tier ?? 1;
      }
      const isFallback = alias !== firstAlias;
      if (isFallback && excluded.size > 0) {
        callbacks?.onFallback?.({
          from: firstAlias,
          to: alias,
          reason: lastError?.code ?? "capability_or_error",
          agent_id: agent.agent_id,
          task_id: opts.task_id,
        });
        callbacks?.onEvent?.("fallback_taken", {
          trace_id: traceId,
          agent_id: agent.agent_id,
          task_id: opts.task_id,
          from: firstAlias,
          to: alias,
          reason: lastError?.code ?? "capability_or_error",
        });
      }

      // Apply per-alias prompt adapter
      const adaptedReq: NormalizedRequest = {
        ...structuredClone(opts.request),
        system: applyPromptAdapter(opts.request.system, config.prompt_adapters?.[alias]),
        params: {
          ...(entry.params ?? {}),
          ...(opts.request.params ?? {}),
        },
      };

      let switchToNext = false;
      for (let attempt = 1; attempt <= retryPolicy.max_attempts_per_model; attempt++) {
        const ctx: CallContext = {
          swarm_id: opts.swarm_id,
          agent_id: agent.agent_id,
          tier: agent.tier,
          team_id: agent.team_id,
          task_id: opts.task_id,
          timeout_ms: limits.timeout_seconds_per_task * 1000,
          abort: opts.abort ?? new AbortController().signal,
          trace_id: traceId,
        };

        callbacks?.onEvent?.("model_call_started", {
          trace_id: traceId,
          agent_id: agent.agent_id,
          task_id: opts.task_id,
          alias,
          provider: entry.provider,
          attempt,
        });

        try {
          const outcome = await this.scheduler.runWithLocks(
            [
              { key: `provider:${entry.provider}`, max: config.budgets?.per_provider?.[entry.provider]?.max_concurrent },
              { key: `model:${alias}`, max: entry.limits?.max_concurrent },
            ],
            async () =>
              this.runWithStrategiesAndTools(adaptedReq, entry, caps, adapter.complete.bind(adapter), ctx, limits, callbacks)
          );

          const recorded = budget.record(config, alias, agent.tier, agent.team_id, outcome.response.usage, false, isFallback);
          if (recorded.crossed80) callbacks?.onBudgetThreshold?.(80, budget.snapshot(config));
          if (recorded.crossed95) callbacks?.onBudgetThreshold?.(95, budget.snapshot(config));

          callbacks?.onLog?.({
            trace_id: traceId,
            swarm_id: opts.swarm_id,
            agent_id: agent.agent_id,
            tier: agent.tier,
            team_id: agent.team_id,
            task_id: opts.task_id,
            alias,
            provider: entry.provider,
            model_used: outcome.response.model_used,
            attempt,
            fallback_from: isFallback ? firstAlias : null,
            usage: outcome.response.usage,
            latency_ms: outcome.response.latency_ms,
            stop_reason: outcome.response.stop_reason,
            error: null,
            cost_units: recorded.cost,
            timestamp: new Date().toISOString(),
          });

          callbacks?.onEvent?.("model_call_succeeded", {
            trace_id: traceId,
            agent_id: agent.agent_id,
            task_id: opts.task_id,
            alias,
            provider: entry.provider,
            latency_ms: outcome.response.latency_ms,
          });

          const degradedReview =
            isFallback &&
            firstCostTier !== null &&
            (entry.cost_tier ?? 1) < firstCostTier &&
            (agent.tier === "team_lead" || agent.role_id?.includes("review"));

          return {
            response: outcome.response,
            parsed_json: outcome.parsed_json,
            strategy_used: outcome.strategy,
            produced_by: {
              alias,
              provider: entry.provider,
              model_used: outcome.response.model_used,
              fallback_from: isFallback ? firstAlias : null,
              degraded_review: degradedReview || undefined,
              repaired: outcome.repaired || undefined,
            },
          };
        } catch (err) {
          const norm = err instanceof SwarmAdapterError ? err : adapter.mapError(err);
          lastError = norm;

          budget.record(config, alias, agent.tier, agent.team_id, { input_tokens: 0, output_tokens: 0 }, true, isFallback);

          callbacks?.onLog?.({
            trace_id: traceId,
            swarm_id: opts.swarm_id,
            agent_id: agent.agent_id,
            tier: agent.tier,
            team_id: agent.team_id,
            task_id: opts.task_id,
            alias,
            provider: entry.provider,
            model_used: entry.model ?? "unknown",
            attempt,
            fallback_from: isFallback ? firstAlias : null,
            usage: { input_tokens: 0, output_tokens: 0 },
            latency_ms: 0,
            stop_reason: "error",
            error: {
              code: norm.code,
              message: norm.message,
              retryable: norm.retryable,
              provider_status: norm.provider_status,
            },
            cost_units: 0,
            timestamp: new Date().toISOString(),
          });

          if (norm.code === "rate_limit") {
            callbacks?.onEvent?.("rate_limit_hit", { alias, provider: entry.provider, attempt });
          }

          callbacks?.onEvent?.("model_call_failed", {
            trace_id: traceId,
            agent_id: agent.agent_id,
            task_id: opts.task_id,
            alias,
            code: norm.code,
            attempt,
          });

          // Never retry blindly on content_filtered or invalid_request
          if (norm.code === "content_filtered" || norm.code === "invalid_request") {
            throw new SwarmAdapterError(norm);
          }

          if (retryPolicy.switch_on.includes(norm.code) || norm.code === "output_malformed") {
            switchToNext = true;
            break;
          }

          if (attempt < retryPolicy.max_attempts_per_model && retryPolicy.retry_on.includes(norm.code) && !ctx.abort.aborted) {
            const delay = norm.retry_after_ms ?? retryPolicy.backoff_ms[attempt - 1] ?? 500;
            await sleep(Math.min(delay, 10000), ctx.abort);
            continue;
          }

          switchToNext = true;
        }
      }

      if (switchToNext) {
        excluded.add(alias);
        continue;
      }
    }
  }

  private async runWithStrategiesAndTools(
    baseReq: NormalizedRequest,
    entry: ModelEntry,
    caps: Capabilities,
    completeFn: (req: NormalizedRequest, entry: ModelEntry, ctx: CallContext) => Promise<NormalizedResponse>,
    ctx: CallContext,
    limits: SwarmLimits,
    callbacks?: PipelineCallbacks
  ): Promise<{ response: NormalizedResponse; parsed_json?: unknown; strategy?: string; repaired?: boolean }> {
    const wantsJson = baseReq.response_format?.type === "json";
    const schema = baseReq.response_format?.schema;

    // Select structured output strategy ladder (PROVIDER_ADAPTERS.md §5)
    let strategy = "text";
    const req = structuredClone(baseReq);
    const SUBMIT_TOOL = "__submit_structured_output";

    if (wantsJson) {
      if (caps.structured_output === "native_schema" && schema) {
        strategy = "native_schema";
      } else if (caps.tool_calling && schema) {
        strategy = "tool_forced";
        req.tools = [
          ...(req.tools ?? []),
          { name: SUBMIT_TOOL, description: "Submit the final JSON output matching the schema.", input_schema: schema },
        ];
        req.tool_choice = { name: SUBMIT_TOOL };
      } else if (caps.structured_output === "json_mode" || caps.structured_output === "native_schema") {
        strategy = "json_mode";
      } else {
        strategy = "prompt_only";
        req.system += "\n\nRespond with ONLY valid JSON. No markdown code fences, no preamble, no trailing commentary.";
      }
    }

    // Server-side tool loop (capped at max_tool_iterations)
    let response = await completeFn(req, entry, ctx);
    let iterations = 0;

    while (
      response.tool_calls.length > 0 &&
      callbacks?.toolExecutor &&
      !(strategy === "tool_forced" && response.tool_calls.some((tc) => tc.name === SUBMIT_TOOL))
    ) {
      iterations += 1;
      if (iterations > limits.max_tool_iterations) {
        throw new SwarmAdapterError({
          code: "invalid_request",
          message: `Exceeded max_tool_iterations (${limits.max_tool_iterations}).`,
          retryable: false,
        });
      }

      req.messages.push({
        role: "assistant",
        content: [
          ...(response.text ? [{ type: "text" as const, text: response.text }] : []),
          ...response.tool_calls.map((tc) => ({
            type: "tool_use" as const,
            id: tc.id,
            name: tc.name,
            input: tc.input,
          })),
        ],
      });

      for (const tc of response.tool_calls) {
        const result = await callbacks.toolExecutor(tc);
        req.messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }],
        });
      }

      response = await completeFn(req, entry, ctx);
    }

    if (!wantsJson) {
      return { response, strategy };
    }

    // Extract & validate JSON; repair once on the same model if malformed
    const extractAndCheck = (resp: NormalizedResponse): { ok: true; data: unknown } | { ok: false; err: string } => {
      let candidate: unknown = undefined;
      if (strategy === "tool_forced") {
        const forced = resp.tool_calls.find((tc) => tc.name === SUBMIT_TOOL);
        if (forced) candidate = forced.input;
      }
      if (candidate === undefined) {
        if (resp.json !== undefined) {
          candidate = resp.json;
        } else {
          const cleaned = stripCodeFencesAndExtractJson(resp.text);
          try {
            candidate = JSON.parse(cleaned);
          } catch (e) {
            return { ok: false, err: `JSON parse error: ${(e as Error).message}` };
          }
        }
      }
      if (schema) {
        const check = this.validateSchema(schema, candidate);
        if (!check.ok) return { ok: false, err: `Schema validation error: ${check.errors}` };
      }
      return { ok: true, data: candidate };
    };

    const firstCheck = extractAndCheck(response);
    if (firstCheck.ok) {
      // Execute `actions` array convention if model lacks tool calling
      if (!caps.tool_calling && callbacks?.toolExecutor && firstCheck.data && typeof firstCheck.data === "object") {
        const actions = (firstCheck.data as { actions?: Array<{ tool: string; args: Record<string, unknown> }> }).actions;
        if (Array.isArray(actions)) {
          for (let i = 0; i < Math.min(actions.length, limits.max_tool_iterations); i++) {
            const act = actions[i];
            await callbacks.toolExecutor({ id: `act_${i}`, name: act.tool, input: act.args ?? {} });
          }
        }
      }
      response.json = firstCheck.data;
      return { response, parsed_json: firstCheck.data, strategy };
    }

    // Re-prompt once on the same model with the exact parse/validation error
    const repairReq = structuredClone(req);
    repairReq.messages.push(
      { role: "assistant", content: [{ type: "text", text: response.text || JSON.stringify(response.tool_calls) }] },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `Your previous output failed validation:\n${firstCheck.err}\nReturn ONLY corrected valid JSON matching the required schema. No markdown fences or prose.`,
          },
        ],
      }
    );
    const repairedResp = await completeFn(repairReq, entry, ctx);
    const secondCheck = extractAndCheck(repairedResp);
    if (secondCheck.ok) {
      repairedResp.json = secondCheck.data;
      callbacks?.onEvent?.("output_repaired", {
        agent_id: ctx.agent_id,
        task_id: ctx.task_id,
        alias: entry.alias,
        first_error: firstCheck.err,
      });
      return { response: repairedResp, parsed_json: secondCheck.data, strategy, repaired: true };
    }

    throw new SwarmAdapterError({
      code: "output_malformed",
      message: `Output failed validation after repair attempt: ${secondCheck.err}`,
      retryable: false,
    });
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true }
    );
  });
}
