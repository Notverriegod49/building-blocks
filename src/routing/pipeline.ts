import { ForbiddenDecision, InvalidDecision } from "../decision-errors.js";
import crypto from "node:crypto";
import { RE2JS } from "re2js";
import AjvModule from "ajv";
import type {
  BudgetConfig,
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
import { CACHE_WRITE_RATE, cachesPrompt, estimateOutputTokens, estimateRequestTokens, stripCodeFencesAndExtractJson, tokenCount } from "../adapters/base.js";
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

// Ajv calls this factory for both pattern and patternProperties. Never fall
// back to native backtracking, even when a schema arrives via a local $ref.
function safePattern(source: string) {
  if (typeof source !== "string" || source.length > 1024) {
    throw new Error("Schema pattern must be a string of at most 1024 characters.");
  }
  try {
    return RE2JS.compile(source);
  } catch (e) {
    throw new Error("Unsupported schema pattern (RE2 syntax required): " + (e as Error).message);
  }
}

const ajv = new AjvCtor({ allErrors: true, strict: false, code: { regExp: safePattern } });

// Check even unused definitions and always-valid patternProperties, which
// Ajv can skip during compilation. Ignore examples and literal enum values.
export function checkSchemaPatterns(schema: unknown): void {
  if (!schema || typeof schema !== "object") return;
  for (const [key, value] of Object.entries(schema)) {
    if (key === "pattern") safePattern(value);
    else if (["properties", "patternProperties", "definitions", "$defs", "dependencies", "dependentSchemas"].includes(key)) {
      for (const [name, child] of Object.entries(value ?? {})) {
        if (key === "patternProperties") safePattern(name);
        checkSchemaPatterns(child);
      }
    } else if (["additionalProperties", "additionalItems", "items", "prefixItems", "contains", "propertyNames",
      "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "unevaluatedProperties", "unevaluatedItems"].includes(key)) {
      if (Array.isArray(value)) value.forEach(checkSchemaPatterns);
      else checkSchemaPatterns(value);
    }
  }
}

export function checkEmbeddedSchemas(value: unknown): void {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (key === "output_schema") checkSchemaPatterns(child);
    else checkEmbeddedSchemas(child);
  }
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  max_attempts_per_model: 2,
  backoff_ms: [500, 2000],
  retry_on: ["timeout", "rate_limit", "server_error", "unknown"],
  switch_on: ["auth_error", "model_not_found", "context_exceeded", "capability_missing"],
};

function abortedError(message = "Call aborted."): SwarmAdapterError {
  return new SwarmAdapterError({ code: "timeout", message, retryable: false });
}

interface SemaphoreWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

/**
 * Counting semaphore with direct slot handoff: release() transfers the slot to
 * the next waiter synchronously, so a concurrent acquire() can never steal a
 * slot that was already promised (the old decrement-then-wake pattern allowed
 * active > max under burst). Waiters can be cancelled via AbortSignal.
 */
class Semaphore {
  private active = 0;
  private queue: SemaphoreWaiter[] = [];

  constructor(private readonly max: number) {}

  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(abortedError("Aborted before acquiring a concurrency slot."));
    }
    if (this.active < this.max) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: SemaphoreWaiter = { resolve, reject, cleanup: () => {} };
      if (signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(waiter);
          if (idx >= 0) this.queue.splice(idx, 1);
          reject(abortedError("Aborted while waiting for a concurrency slot."));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      this.queue.push(waiter);
    });
  }

  get idle(): boolean { return this.active === 0; }

  release(): void {
    const next = this.queue.shift();
    if (next) {
      // Slot transfers directly to the waiter; active stays unchanged.
      next.cleanup();
      next.resolve();
    } else {
      this.active = Math.max(0, this.active - 1);
    }
  }
}

export class ConcurrencyScheduler {
  private locks = new Map<string, Semaphore>();

  async runWithLocks<T>(
    keysAndCaps: Array<{ key: string; max?: number }>,
    fn: () => Promise<T>,
    opts?: { abort?: AbortSignal }
  ): Promise<T> {
    const acquired: [string, Semaphore][] = [];
    // Sort keys to prevent deadlock; dedupe repeated keys.
    const sorted = [...keysAndCaps]
      .filter((k) => typeof k.max === "number" && k.max > 0)
      .sort((a, b) => a.key.localeCompare(b.key));
    const seen = new Set<string>();

    try {
      for (const item of sorted) {
        if (seen.has(item.key)) continue;
        seen.add(item.key);
        if (opts?.abort?.aborted) throw abortedError("Aborted before acquiring a concurrency slot.");
        let sem = this.locks.get(item.key);
        if (!sem) {
          // First use fixes the capacity for this key's lifetime.
          sem = new Semaphore(item.max!);
          this.locks.set(item.key, sem);
        }
        await sem.acquire(opts?.abort);
        acquired.push([item.key, sem]);
      }
      return await fn();
    } finally {
      for (const [key, sem] of acquired.reverse()) {
        sem.release();
        if (sem.idle) this.locks.delete(key);
      }
    }
  }
}

export interface BudgetReservation {
  id: string;
  alias: string;
  tier: Tier;
  team_id?: string;
  tokens: number;
  cost: number;
  /** Prompt tokens assumed to be written to the provider's cache. */
  cache_write_tokens?: number;
}

/** What a call may use. All of the prompt can be a cache write, which costs extra. */
export interface CallEstimate {
  input_tokens: number;
  output_tokens: number;
  cache_write_tokens?: number;
}

interface BudgetWaiter {
  notify: () => void;
}

const DEFAULT_BUDGET_WAIT_MS = 30_000;

export interface BudgetTrackerOptions {
  /**
   * Opt-in conservative admission. Reservations never shrink: every call
   * reserves its full worst case (prompt estimate + worst_case_output_tokens)
   * and is rejected unless that worst case fits entirely in the remaining
   * headroom. The reservation-derived wire cap then clamps output to the
   * configured worst case, so providers whose actual usage stays within it
   * can never push settled totals past the configured limits — even when
   * they ignore the wire cap. Default (false) keeps shrink-to-headroom
   * admission with bounded, non-stacking overshoot exposure.
   */
  conservative?: boolean;
  /**
   * Explicit per-call worst-case output tokens. Required when conservative
   * is true; must be a finite number >= 1 (fractional values are rounded up).
   * The operator declares this bound: usage beyond it is still recorded
   * truthfully and stops further spend, but cannot be prevented a priori.
   */
  worst_case_output_tokens?: number;
}

/**
 * Validate config-level budget options and map them to BudgetTrackerOptions.
 * Callers run this BEFORE any provider contact (validation pings included) so
 * an invalid conservative configuration is rejected up front:
 * - conservative must be a boolean when present;
 * - worst_case_output_tokens must be a finite number >= 1 when present;
 * - conservative: true requires worst_case_output_tokens;
 * - worst_case_output_tokens is only valid with conservative: true (a declared
 *   worst case the runtime would silently ignore is a misconfiguration);
 * - a cached_in rate must be between 0 and the input rate, because calls
 *   reserve the full input rate before anyone knows what was cached.
 * Absent fields map to the default (shrink-to-headroom) tracker options.
 */
export function budgetTrackerOptionsFromConfig(budgets?: Partial<BudgetConfig>): BudgetTrackerOptions {
  const conservative = budgets?.conservative;
  const worst = budgets?.worst_case_output_tokens;
  if (conservative !== undefined && typeof conservative !== "boolean") {
    throw new Error("budgets.conservative must be a boolean.");
  }
  if (worst !== undefined && (typeof worst !== "number" || !Number.isFinite(worst) || worst < 1)) {
    throw new Error("budgets.worst_case_output_tokens must be a finite number >= 1.");
  }
  if (conservative === true && worst === undefined) {
    throw new Error("budgets.conservative: true requires budgets.worst_case_output_tokens (a finite number >= 1).");
  }
  if (worst !== undefined && conservative !== true) {
    throw new Error(
      "budgets.worst_case_output_tokens is only valid with budgets.conservative: true; set conservative or remove the field."
    );
  }
  for (const [alias, rate] of Object.entries(budgets?.cost_units ?? {})) {
    const cached = rate?.cached_in;
    if (cached !== undefined && !(typeof cached === "number" && cached >= 0 && cached <= rate.in)) {
      throw new Error(`budgets.cost_units.${alias}.cached_in must be a number from 0 to its "in" rate.`);
    }
  }
  return conservative === true ? { conservative: true, worst_case_output_tokens: worst } : {};
}

/**
 * Race-free budget admission and truthful settlement for tokens AND cost.
 *
 * Guarantee boundary — default mode: committed + reserved never exceeds the
 * configured limits at admission time (synchronous check-and-mutate). A
 * shrunk reservation consumes ALL remaining headroom on its axis, so no
 * second call can be admitted while it is in flight: overshoot exposure
 * cannot stack across parallel calls. Providers honoring the
 * reservation-derived wire cap never overshoot; a provider that ignores the
 * cap may settle up to its full estimate, which is recorded truthfully
 * (never truncated), surfaced via budget_overspend/getOverspend, quantified
 * while in flight via getExposure, and blocks every further admission,
 * retry, fallback, tool iteration and repair once settled.
 *
 * Guarantee boundary — conservative mode (opt-in): reservations cover the
 * configured per-call worst case and never shrink, so settled totals stay
 * within the limits for any provider whose actual usage stays within that
 * worst case. Neither mode assumes control over provider billing: usage
 * beyond the reserved worst case is always recorded as-is and stops further
 * spend; it is never hidden or clamped.
 */
export class BudgetTracker {
  private byAlias: Record<string, UsageBucket> = {};
  private byTeam: Record<string, UsageBucket> = {};
  private byTier: Record<string, UsageBucket> = {};
  private totalTokens = 0;
  private totalCost = 0;
  private reservedTokens = 0;
  private reservedCost = 0;
  private reservations = new Map<string, BudgetReservation>();
  private exposureByReservation = new Map<string, { tokens: number; cost: number }>();
  private budgetWaiters: BudgetWaiter[] = [];
  private overspendTokens = 0;
  private overspendCost = 0;
  private overspendCalls = 0;
  public warning80Triggered = false;
  public freeze95Triggered = false;

  constructor(private readonly options: BudgetTrackerOptions = {}) {
    if (options.conservative) {
      const worst = options.worst_case_output_tokens;
      if (typeof worst !== "number" || !Number.isFinite(worst) || worst < 1) {
        throw new Error(
          "BudgetTracker: conservative mode requires worst_case_output_tokens to be a finite number >= 1."
        );
      }
    }
  }

  private ensure(map: Record<string, UsageBucket>, key: string): UsageBucket {
    if (!map[key]) {
      map[key] = { input_tokens: 0, output_tokens: 0, total_tokens: 0, cost_units: 0, calls: 0, errors: 0, fallbacks: 0 };
    }
    return map[key];
  }

  private limits(config: SwarmConfig): { tokenLimit: number; costLimit: number } {
    return {
      tokenLimit: config.budgets?.token_budget_total ?? config.limits?.token_budget_total ?? DEFAULT_LIMITS.token_budget_total,
      costLimit: config.budgets?.cost_ceiling ?? 0,
    };
  }

  computeCost(config: SwarmConfig, alias: string, usage: Usage): number {
    const rate = config.budgets?.cost_units?.[alias];
    const extra = (usage.cache_write_tokens ?? 0) * (CACHE_WRITE_RATE - 1);
    if (rate) {
      const cached = usage.cached_input_tokens ?? 0;
      return (
        ((usage.input_tokens - cached + extra) / 1000) * rate.in +
        (cached / 1000) * (rate.cached_in ?? rate.in) +
        (usage.output_tokens / 1000) * rate.out
      );
    }
    const tier = config.models[alias]?.cost_tier ?? 1;
    return ((usage.input_tokens + extra + usage.output_tokens) / 1000) * tier * 0.2;
  }

  /**
   * Atomically reserve estimated tokens and cost for one model call BEFORE it
   * is admitted. Synchronous (no await between check and mutation), so parallel
   * callers can never oversubscribe the budget: committed + reserved is always
   * <= the configured limits at admission time. Reservations shrink to the
   * remaining headroom when the worst-case estimate does not fit, but a call is
   * rejected outright when even its prompt estimate cannot be afforded.
   * A shrunk reservation may still settle up to its full estimate, so its
   * overshoot exposure (desired - reserved) is counted against later admissions
   * until it settles or releases; parallel under-reserved calls cannot stack
   * (a shrunk reservation holds all remaining headroom, blocking further
   * admissions until it settles or releases).
   * In conservative mode (constructor opt-in) the output estimate is the
   * configured per-call worst case and shrinking is refused outright: a call
   * is admitted only if its full worst case fits the remaining headroom.
   * Throws SwarmAdapterError(budget_exceeded) on rejection.
   */
  tryReserve(
    config: SwarmConfig,
    alias: string,
    tier: Tier,
    teamId: string | undefined,
    estimate: CallEstimate,
    opts?: { optional?: boolean }
  ): BudgetReservation {
    const { tokenLimit, costLimit } = this.limits(config);
    const heldTokens = this.totalTokens + this.reservedTokens;
    const heldCost = this.totalCost + this.reservedCost;

    if (opts?.optional) {
      const tokenPct = tokenLimit > 0 ? (heldTokens / tokenLimit) * 100 : 0;
      const costPct = costLimit > 0 ? (heldCost / costLimit) * 100 : 0;
      if (Math.max(tokenPct, costPct) >= 95) {
        throw new SwarmAdapterError({
          code: "budget_exceeded",
          message: "Budget is at >=95%; optional work is frozen.",
          retryable: false,
        });
      }
    }

    const availTokens = tokenLimit > 0 ? tokenLimit - heldTokens : Number.POSITIVE_INFINITY;
    const availCost = costLimit > 0 ? costLimit - heldCost : Number.POSITIVE_INFINITY;

    if (availTokens <= 0 || availCost <= 0) {
      throw new SwarmAdapterError({
        code: "budget_exceeded",
        message: `Swarm budget exhausted (tokens ${heldTokens}/${tokenLimit}, cost ${Number(heldCost.toFixed(4))}/${costLimit}).`,
        retryable: false,
      });
    }

    const estIn = Math.max(0, Math.ceil(estimate.input_tokens));
    // Conservative mode reserves the operator-configured per-call worst case
    // instead of the request's output estimate; the reservation-derived wire
    // cap then clamps the provider to that worst case.
    const estOut = this.options.conservative
      ? Math.ceil(this.options.worst_case_output_tokens!)
      : Math.max(0, Math.ceil(estimate.output_tokens));
    const minCost = this.computeCost(config, alias, { input_tokens: estIn, output_tokens: 0, cache_write_tokens: estimate.cache_write_tokens });
    if (availTokens < estIn || availCost < minCost) {
      throw new SwarmAdapterError({
        code: "budget_exceeded",
        message: `Insufficient remaining budget for prompt (needs ${estIn} tokens / ${Number(minCost.toFixed(4))} cost units; available ${Math.floor(availTokens)} tokens / ${Number(availCost.toFixed(4))} cost units).`,
        retryable: false,
      });
    }

    const desiredTokens = estIn + estOut;
    const desiredCost = this.computeCost(config, alias, { input_tokens: estIn, output_tokens: estOut, cache_write_tokens: estimate.cache_write_tokens });
    if (this.options.conservative && (desiredTokens > availTokens || desiredCost > availCost)) {
      throw new SwarmAdapterError({
        code: "budget_exceeded",
        message: `Conservative admission never shrinks: per-call worst case needs ${desiredTokens} tokens / ${Number(desiredCost.toFixed(4))} cost units; available ${Math.floor(availTokens)} tokens / ${Number(availCost.toFixed(4))} cost units.`,
        retryable: false,
      });
    }
    const exposure = this.outstandingExposure();
    if (
      (tokenLimit > 0 && heldTokens + exposure.tokens + estIn > tokenLimit) ||
      (costLimit > 0 && heldCost + exposure.cost + minCost > costLimit)
    ) {
      throw new SwarmAdapterError({
        code: "budget_exceeded",
        message: `Budget headroom is exposed to in-flight calls that may settle up to their estimates (exposure ${exposure.tokens} tokens / ${Number(exposure.cost.toFixed(4))} cost units; available ${Math.floor(availTokens)} tokens / ${Number(availCost.toFixed(4))} cost units).`,
        retryable: false,
      });
    }
    const reservation: BudgetReservation = {
      id: `rsv_${crypto.randomUUID().slice(0, 8)}`,
      alias,
      tier,
      team_id: teamId,
      tokens: Math.min(desiredTokens, availTokens),
      cost: Math.min(desiredCost, availCost),
      ...(estimate.cache_write_tokens ? { cache_write_tokens: estimate.cache_write_tokens } : {}),
    };
    this.reservations.set(reservation.id, reservation);
    this.exposureByReservation.set(reservation.id, {
      tokens: desiredTokens - reservation.tokens,
      cost: desiredCost - reservation.cost,
    });
    this.reservedTokens += reservation.tokens;
    this.reservedCost += reservation.cost;
    return reservation;
  }

  /** Total amount in-flight calls could still overshoot their reservations by. */
  private outstandingExposure(): { tokens: number; cost: number } {
    let tokens = 0;
    let cost = 0;
    for (const e of this.exposureByReservation.values()) {
      tokens += e.tokens;
      cost += e.cost;
    }
    return { tokens, cost };
  }

  /**
   * Admission with bounded waiting on transient contention. When committed +
   * reserved cannot afford the call but in-flight reservations could still
   * settle below their worst-case estimates and free headroom, wait for a
   * settlement/release and re-check instead of fail-fasting. The synchronous
   * tryReserve check remains the single race-free admission gate, so
   * committed + reserved never exceeds the limits at admission time.
   *
   * Guarantees: waiters re-check in FIFO enqueue order (fairness); waiting is
   * bounded by wait_ms and cancellable via abort (bounded cancellation); a
   * waiter holds no reservation of its own, and every outstanding reservation
   * belongs to an actively executing call that will settle or release it, so
   * waiting can never deadlock the calls it waits on. Optional work and calls
   * that committed usage alone already rules out still fail fast.
   */
  async reserve(
    config: SwarmConfig,
    alias: string,
    tier: Tier,
    teamId: string | undefined,
    estimate: CallEstimate,
    opts?: { optional?: boolean; abort?: AbortSignal; wait_ms?: number }
  ): Promise<BudgetReservation> {
    const abort = opts?.abort;
    const deadline = Date.now() + Math.max(0, opts?.wait_ms ?? DEFAULT_BUDGET_WAIT_MS);
    const estIn = Math.max(0, Math.ceil(estimate.input_tokens));
    const minCost = this.computeCost(config, alias, { input_tokens: estIn, output_tokens: 0, cache_write_tokens: estimate.cache_write_tokens });
    let lastError: SwarmAdapterError | null = null;
    let boosted = false;
    let woken = false;

    for (;;) {
      if (abort?.aborted) throw abortedError("Aborted while waiting for budget headroom.");

      const queueAhead = this.budgetWaiters.length > 0;
      const attempted = woken || !queueAhead;
      if (attempted) {
        woken = false;
        try {
          const reservation = this.tryReserve(config, alias, tier, teamId, estimate, { optional: opts?.optional });
          if (this.affordableOutput(config, reservation, estIn) >= 1) return reservation;
          this.release(reservation);
          lastError = new SwarmAdapterError({
            code: "budget_exceeded",
            message: "Remaining budget covers the prompt but cannot afford any output tokens.",
            retryable: false,
          });
        } catch (e) {
          if (!(e instanceof SwarmAdapterError) || e.code !== "budget_exceeded") throw e;
          lastError = e;
        }
        if (opts?.optional || !this.couldSettlementHelp(config, estIn, minCost)) throw lastError;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw lastError ?? new SwarmAdapterError({
          code: "budget_exceeded",
          message: "Timed out waiting for budget headroom from pending settlements.",
          retryable: false,
        });
      }
      const wait = this.waitForBudgetChange(abort, remaining);
      if (!attempted && !boosted) {
        // Arrived behind queued waiters without a fresh check: guarantee one
        // recheck so headroom that is already free (but too small for the
        // queued estimates) is not missed while no further settlement comes.
        boosted = true;
        queueMicrotask(() => wait.notify());
      }
      await wait.promise;
      woken = true;
    }
  }

  /**
   * Whether waiting could still make the call affordable: some reservation is
   * in flight (its holder will settle or release it) and committed usage alone
   * still leaves room for the prompt plus at least a sliver of output.
   * Committed usage only grows, so once it rules the call out, no settlement
   * can help and admission must fail fast instead of waiting.
   */
  private couldSettlementHelp(config: SwarmConfig, estIn: number, minCost: number): boolean {
    if (this.reservations.size === 0) return false;
    const { tokenLimit, costLimit } = this.limits(config);
    if (tokenLimit > 0 && this.totalTokens + estIn >= tokenLimit) return false;
    if (costLimit > 0 && this.totalCost + minCost >= costLimit) return false;
    return true;
  }

  /** Wake queued admission waiters in FIFO order so they re-check in arrival order. */
  private notifyBudgetChange(): void {
    const waiters = this.budgetWaiters;
    this.budgetWaiters = [];
    for (const waiter of waiters) waiter.notify();
  }

  private waitForBudgetChange(
    signal: AbortSignal | undefined,
    ms: number
  ): { promise: Promise<void>; notify: () => void } {
    let resolveFn!: () => void;
    let rejectFn!: (err: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      const idx = this.budgetWaiters.indexOf(waiter);
      if (idx >= 0) this.budgetWaiters.splice(idx, 1);
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = () => {
      if (done) return;
      done = true;
      cleanup();
      resolveFn();
    };
    const onAbort = () => {
      if (done) return;
      done = true;
      cleanup();
      rejectFn(abortedError("Aborted while waiting for budget headroom."));
    };
    const waiter: BudgetWaiter = { notify: finish };
    if (signal?.aborted) {
      done = true;
      rejectFn(abortedError("Aborted while waiting for budget headroom."));
      return { promise, notify: () => {} };
    }
    timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    this.budgetWaiters.push(waiter);
    return { promise, notify: finish };
  }

  /**
   * Release a reservation without recording usage (failed or cancelled call).
   * Idempotent. Wakes admission waiters so they can re-check the freed headroom.
   */
  release(reservation: BudgetReservation): void {
    if (!this.reservations.delete(reservation.id)) return;
    this.exposureByReservation.delete(reservation.id);
    this.reservedTokens = Math.max(0, this.reservedTokens - reservation.tokens);
    this.reservedCost = Math.max(0, this.reservedCost - reservation.cost);
    this.notifyBudgetChange();
  }

  /**
   * Max output tokens a reservation can still afford after covering the
   * prompt: the smaller of its token headroom and its cost headroom. Used to
   * clamp the wire max_tokens so a shrunk reservation cannot be overrun by
   * provider output.
   */
  affordableOutput(config: SwarmConfig, reservation: BudgetReservation, inputTokens: number): number {
    const estIn = Math.max(0, Math.ceil(inputTokens));
    const tokenHeadroom = Math.max(0, reservation.tokens - estIn);
    const inputCost = this.computeCost(config, reservation.alias, { input_tokens: estIn, output_tokens: 0, cache_write_tokens: reservation.cache_write_tokens });
    const outputBudget = Math.max(0, reservation.cost - inputCost);
    const rate = config.budgets?.cost_units?.[reservation.alias];
    const outPer1k = rate ? rate.out : (config.models[reservation.alias]?.cost_tier ?? 1) * 0.2;
    const costHeadroom = outPer1k > 0 ? (outputBudget / outPer1k) * 1000 : Number.POSITIVE_INFINITY;
    return Math.max(0, Math.floor(Math.min(tokenHeadroom, costHeadroom)));
  }

  /**
   * Release the reservation and record the actual usage of the finished call.
   * Any overshoot beyond the reservation (provider ignored the cap, or the
   * estimate was low) is recorded truthfully and accumulated for overspend
   * visibility instead of being hidden by the reservation size.
   */
  settle(
    config: SwarmConfig,
    reservation: BudgetReservation,
    usage: Usage,
    isError: boolean,
    isFallback: boolean
  ): { cost: number; crossed80: boolean; crossed95: boolean; overshoot_tokens: number; overshoot_cost: number } {
    const actualTokens = usage.input_tokens + usage.output_tokens;
    const actualCost = this.computeCost(config, reservation.alias, usage);
    const overshootTokens = Math.max(0, actualTokens - reservation.tokens);
    const overshootCost = Math.max(0, actualCost - reservation.cost);
    if (overshootTokens > 0 || overshootCost > 0) {
      this.overspendTokens += overshootTokens;
      this.overspendCost = Number((this.overspendCost + overshootCost).toFixed(4));
      this.overspendCalls += 1;
    }
    this.release(reservation);
    const recorded = this.record(config, reservation.alias, reservation.tier, reservation.team_id, usage, isError, isFallback);
    return { ...recorded, overshoot_tokens: overshootTokens, overshoot_cost: Number(overshootCost.toFixed(4)) };
  }

  /** Outstanding (in-flight) reservations, for observability. */
  getReserved(): { tokens: number; cost: number } {
    return { tokens: this.reservedTokens, cost: Number(this.reservedCost.toFixed(4)) };
  }

  /** Cumulative settled usage beyond reservations, for overspend visibility. */
  getOverspend(): { tokens: number; cost: number; calls: number } {
    return { tokens: this.overspendTokens, cost: Number(this.overspendCost.toFixed(4)), calls: this.overspendCalls };
  }

  /**
   * Outstanding overshoot exposure: how much in-flight calls could still
   * settle beyond their reservations if they consume their full estimates
   * (sum of desired - reserved over outstanding reservations). Admission
   * counts this against later calls, so it quantifies the worst-case
   * overshoot still possible at this instant. Always zero in conservative
   * mode (reservations never shrink) and after every call settles/releases.
   */
  getExposure(): { tokens: number; cost: number } {
    const exposure = this.outstandingExposure();
    return { tokens: exposure.tokens, cost: Number(exposure.cost.toFixed(4)) };
  }

  /**
   * Restore committed accounting from a previously taken snapshot (checkpoint
   * recovery). Replaces totals, buckets and threshold flags; reserved state is
   * reset to zero. Refuses to run while reservations are in flight, because
   * settling them afterwards would double-count usage already in the snapshot.
   */
  restore(snapshot: BudgetSnapshot): void {
    if (this.reservations.size > 0) {
      throw new Error("BudgetTracker.restore: cannot restore while reservations are in flight; settle or release them first.");
    }
    const finiteNonNegative = (n: unknown): boolean => typeof n === "number" && Number.isFinite(n) && n >= 0;
    const scalars = [snapshot.total_tokens, snapshot.total_cost, snapshot.token_budget_total, snapshot.cost_ceiling];
    if (!scalars.every(finiteNonNegative)) {
      throw new Error("BudgetTracker.restore: snapshot contains invalid numeric fields.");
    }
    for (const map of [snapshot.by_alias, snapshot.by_team, snapshot.by_tier]) {
      for (const bucket of Object.values(map ?? {})) {
        const fields = [bucket.input_tokens, bucket.output_tokens, bucket.total_tokens, bucket.cost_units, bucket.calls, bucket.errors, bucket.fallbacks, bucket.cached_input_tokens ?? 0];
        if (!fields.every(finiteNonNegative)) {
          throw new Error("BudgetTracker.restore: snapshot contains an invalid usage bucket.");
        }
      }
    }
    this.byAlias = structuredClone(snapshot.by_alias ?? {});
    this.byTeam = structuredClone(snapshot.by_team ?? {});
    this.byTier = structuredClone(snapshot.by_tier ?? {});
    this.totalTokens = snapshot.total_tokens;
    this.totalCost = snapshot.total_cost;
    this.warning80Triggered = Boolean(snapshot.warning_80_triggered);
    this.freeze95Triggered = Boolean(snapshot.freeze_95_triggered);
    this.reservedTokens = 0;
    this.reservedCost = 0;
    this.exposureByReservation.clear();
    // Snapshots carry committed usage only; overspend diagnostics restart fresh.
    this.overspendTokens = 0;
    this.overspendCost = 0;
    this.overspendCalls = 0;
    this.notifyBudgetChange();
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
      if (usage.cached_input_tokens) b.cached_input_tokens = (b.cached_input_tokens ?? 0) + usage.cached_input_tokens;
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
    const { tokenLimit, costLimit } = this.limits(config);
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
  /** Autonomous decisions own repair so every correction is admitted and checkpointed. */
  inspectDecision?: (candidate: unknown) => void;
  /** Check the reply against this instead of the format the model was given. */
  replySchema?: JSONSchema;
  /** Try the next model instead of returning a malformed decision for repair. */
  fallbackOnInvalid?: boolean;
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
  onLog?: (entry: CallLogEntry) => void;
  onFallback?: (info: { from: string; to: string; reason: string; agent_id: string; task_id?: string }) => void;
  onBudgetThreshold?: (level: 80 | 95, snapshot: BudgetSnapshot) => void;
  resetTools?: () => Promise<void>;
  /** True for a call that only sends something, so its author needs no result before reporting. */
  sendsOnly?: (call: ToolCall) => boolean;
  /** Brings the request up to date before a new attempt, because tools may have changed what it shows. */
  refreshRequest?: (req: NormalizedRequest) => Promise<void>;
  toolExecutor?: ToolExecutor;
  peerDigest?: () => string;
}

export interface PipelineResult {
  response: NormalizedResponse;
  produced_by: ProducedBy;
  parsed_json?: unknown;
  strategy_used?: string;
}

interface AttemptAccounting {
  decisionUsage?: Pick<AttemptOutcome, "usage" | "cost">;
  budget: BudgetTracker;
  config: SwarmConfig;
  alias: string;
  tier: Tier;
  teamId?: string;
  isFallback: boolean;
  optional?: boolean;
  callbacks?: PipelineCallbacks;
  traceId: string;
}

interface AttemptOutcome {
  response: NormalizedResponse;
  parsed_json?: unknown;
  strategy?: string;
  repaired?: boolean;
  usage: Usage;
  cost: number;
  model_calls: number;
}

/**
 * Explicit handling of unknown usage: when a provider omits usage or reports
 * non-finite/negative token counts, substitute local estimates and mark the
 * result estimated instead of silently recording zero.
 */
function normalizeUsage(
  usage: Usage | undefined,
  req: NormalizedRequest,
  text: string,
  toolCalls: ToolCall[]
): { usage: Usage; substituted: boolean } {
  const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  if (usage && valid(usage.input_tokens) && valid(usage.output_tokens)) {
    // Neither part can be larger than the prompt it belongs to.
    const { cached_input_tokens, cache_write_tokens, ...rest } = usage;
    const cached = Math.min(tokenCount(cached_input_tokens) ?? 0, usage.input_tokens);
    const written = Math.min(tokenCount(cache_write_tokens) ?? 0, usage.input_tokens - cached);
    return {
      usage: { ...rest, ...(cached ? { cached_input_tokens: cached } : {}), ...(written ? { cache_write_tokens: written } : {}) },
      substituted: false,
    };
  }
  const input = usage && valid(usage.input_tokens) ? usage.input_tokens : estimateRequestTokens(req);
  const output = usage && valid(usage.output_tokens) ? usage.output_tokens : estimateOutputTokens(text, toolCalls);
  return { usage: { input_tokens: input, output_tokens: output, estimated: true }, substituted: true };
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
    singleAttempt?: boolean;
    abort?: AbortSignal;
    callbacks?: PipelineCallbacks;
  }): Promise<PipelineResult> {
    checkSchemaPatterns(opts.request.response_format?.schema);
    const { config, limits, budget, agent, callbacks } = opts;
    const retryPolicy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...(config.retry ?? {}) };
    const traceId = `tr_${crypto.randomUUID().slice(0, 8)}`;
    const abortSignal = opts.abort ?? new AbortController().signal;

    // Fast-fail on committed budget before doing any routing work. The
    // authoritative, race-free admission check (committed + reserved) happens
    // in BudgetTracker.reserve immediately before each model call; transient
    // reservation contention there waits for pending settlements.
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
    // Privacy is enforced here regardless of what the caller passed: private
    // tasks (explicit or default_private) must never route to untagged models.
    reqs.private_only = Boolean(opts.requirements?.private_only || config.privacy?.default_private);

    // Outer capacity holds for the whole call lifecycle (including retries and
    // fallbacks): one in-flight call per agent identity, and a global per-swarm
    // specialist cap. Provider/model slots are acquired per attempt inside.
    const outerLocks: Array<{ key: string; max?: number }> = [
      { key: `agent:${opts.swarm_id}:${agent.agent_id}`, max: 1 },
    ];
    if (agent.tier === "specialist") {
      outerLocks.push({ key: `swarm:${opts.swarm_id}:specialists`, max: limits.max_concurrent_specialists });
    }

    return this.scheduler.runWithLocks(
      outerLocks,
      async () => {
        const excluded = new Set<string>();
        // One logical integration decision spans repair, retries and fallback.
        const decision = { reworkRequired: false };
        let firstAlias: string | null = null;
        let firstCostTier: number | null = null;
        let lastError: NormalizedError | null = null;
        let invalidDecision: InvalidDecision | null = null;

        while (true) {
          if (abortSignal.aborted) throw abortedError();
          let resolution;
          try {
            resolution = this.router.resolve(config, agent, opts.task_model_override, reqs, excluded);
          } catch (e) {
            if (e instanceof NoCapableModelError && invalidDecision) throw invalidDecision;
            if (e instanceof NoCapableModelError && reqs.review_aliases) throw e;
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

          // Defense in depth: never send a private task to an untagged model,
          // even if a resolver implementation regressed.
          if (reqs.private_only && !(entry.tags ?? []).includes("private")) {
            throw new SwarmAdapterError({
              code: "capability_missing",
              message: `Refusing to route private task to model "${alias}" without the "private" tag.`,
              retryable: false,
            });
          }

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

          const accounting: AttemptAccounting = {
            budget,
            config,
            alias,
            tier: agent.tier,
            teamId: agent.team_id,
            isFallback,
            optional: opts.optional_work,
            callbacks,
            traceId,
          };

          let switchToNext = false;
          for (let attempt = 1; attempt <= retryPolicy.max_attempts_per_model; attempt++) {
            if (abortSignal.aborted) throw abortedError();
            if (attempt > 1 || isFallback) {
              await callbacks?.resetTools?.();
              await callbacks?.refreshRequest?.(adaptedReq);
            }
            const ctx: CallContext = {
              swarm_id: opts.swarm_id,
              agent_id: agent.agent_id,
              tier: agent.tier,
              team_id: agent.team_id,
              task_id: opts.task_id,
              timeout_ms: limits.timeout_seconds_per_task * 1000,
              abort: abortSignal,
              trace_id: traceId,
              onStreamProgress: (chunks, bytes) => callbacks?.onEvent?.("model_stream_progress", {
                trace_id: traceId, agent_id: agent.agent_id, task_id: opts.task_id, attempt, chunks, bytes,
              }),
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
              // Provider/model caps come from per-swarm config, so the locks
              // are swarm-scoped: one shared pipeline serves many swarms, and
              // unscoped keys would let the first swarm's cap permanently
              // override every other swarm's different cap for the same
              // provider/alias (first-use-fixes-capacity collision).
              const outcome = await this.scheduler.runWithLocks(
                [
                  { key: `provider:${opts.swarm_id}:${entry.provider}`, max: config.budgets?.per_provider?.[entry.provider]?.max_concurrent },
                  { key: `model:${opts.swarm_id}:${alias}`, max: entry.limits?.max_concurrent },
                ],
                async () =>
                  this.runWithStrategiesAndTools(adaptedReq, entry, caps, adapter.complete.bind(adapter), ctx, limits, accounting, decision),
                { abort: abortSignal }
              );

              // Usage was reserved and settled per model call inside the
              // attempt (including tool iterations and repairs); the log entry
              // carries the reconciled aggregate.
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
                usage: outcome.usage,
                latency_ms: outcome.response.latency_ms,
                stop_reason: outcome.response.stop_reason,
                error: null,
                cost_units: outcome.cost,
                timestamp: new Date().toISOString(),
              });

              callbacks?.onEvent?.("model_call_succeeded", {
                trace_id: traceId,
                agent_id: agent.agent_id,
                task_id: opts.task_id,
                alias,
                provider: entry.provider,
                latency_ms: outcome.response.latency_ms,
                usage: outcome.usage,
                model_calls: outcome.model_calls,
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
              const decisionFailure = err instanceof ForbiddenDecision || err instanceof InvalidDecision;
              const norm = decisionFailure
                ? new SwarmAdapterError({ code: "output_malformed", message: "Decision rejected.", retryable: false })
                : err instanceof SwarmAdapterError ? err : adapter.mapError(err);
              lastError = norm;

              // Failed attempts release their reservation inside the call
              // wrapper; record the error itself with zero usage.
              if (!decisionFailure) budget.record(config, alias, agent.tier, agent.team_id, { input_tokens: 0, output_tokens: 0 }, true, isFallback);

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
                usage: accounting.decisionUsage?.usage ?? { input_tokens: 0, output_tokens: 0 },
                latency_ms: 0,
                stop_reason: "error",
                error: {
                  code: norm.code,
                  message: norm.message,
                  retryable: norm.retryable,
                  provider_status: norm.provider_status,
                },
                cost_units: accounting.decisionUsage?.cost ?? 0,
                timestamp: new Date().toISOString(),
              });

              if (err instanceof InvalidDecision && callbacks?.fallbackOnInvalid) {
                invalidDecision = err;
                switchToNext = true;
                break;
              }
              if (decisionFailure) throw err;
              invalidDecision = null;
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

              if (abortSignal.aborted || (norm.code === "timeout" && !norm.retryable)) throw abortedError();

              if (opts.singleAttempt) throw new SwarmAdapterError(norm);
              // Never retry blindly on content_filtered or invalid_request;
              // budget exhaustion is swarm-wide, so fallback cannot help.
              if (norm.code === "content_filtered" || norm.code === "invalid_request" || norm.code === "budget_exceeded") {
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
      },
      { abort: abortSignal }
    );
  }

  private async runWithStrategiesAndTools(
    baseReq: NormalizedRequest,
    entry: ModelEntry,
    caps: Capabilities,
    completeFn: (req: NormalizedRequest, entry: ModelEntry, ctx: CallContext) => Promise<NormalizedResponse>,
    ctx: CallContext,
    limits: SwarmLimits,
    acct: AttemptAccounting,
    decision: { reworkRequired: boolean }
  ): Promise<AttemptOutcome> {
    const callbacks = acct.callbacks;
    const totals = { input_tokens: 0, output_tokens: 0, cached: 0, written: 0, cost: 0, calls: 0, estimated: false };

    // Every provider call (initial, tool iteration, repair) reserves budget
    // atomically before admission and reconciles actual usage afterwards.
    const callModel = async (req: NormalizedRequest): Promise<NormalizedResponse> => {
      if (ctx.abort.aborted) throw abortedError();
      const estIn = estimateRequestTokens(req);
      const requestedOut = req.params?.max_tokens ?? entry.params?.max_tokens ?? caps.max_output_tokens;
      const maxOut = Number.isFinite(requestedOut) && requestedOut > 0 ? requestedOut : caps.max_output_tokens;
      const estOut = Math.max(1, Math.min(Math.floor(maxOut), Math.floor(caps.max_output_tokens)));
      // Transient contention (committed + reserved temporarily over the line
      // while in-flight calls are about to settle below their estimates) waits
      // for pending settlements instead of fail-fasting. The wait is bounded
      // by the task timeout and the caller's abort signal.
      const reservation = await acct.budget.reserve(
        acct.config,
        acct.alias,
        acct.tier,
        acct.teamId,
        {
          input_tokens: estIn,
          output_tokens: estOut,
          ...(entry.provider === "anthropic" && cachesPrompt(req) ? { cache_write_tokens: estIn } : {}),
        },
        { optional: acct.optional, abort: ctx.abort, wait_ms: ctx.timeout_ms }
      );
      // Enforce the reservation-derived output cap on the wire: when the
      // reservation shrank to remaining headroom, the provider must not be
      // allowed to generate beyond it. No affordable output => refuse the call
      // instead of sending max_tokens=0 (invalid) or an unaffordable cap.
      const allowedOut = acct.budget.affordableOutput(acct.config, reservation, estIn);
      if (allowedOut < 1) {
        acct.budget.release(reservation);
        throw new SwarmAdapterError({
          code: "budget_exceeded",
          message: "Remaining budget covers the prompt but cannot afford any output tokens.",
          retryable: false,
        });
      }
      const cappedReq: NormalizedRequest = {
        ...req,
        params: { ...(req.params ?? {}), max_tokens: Math.min(estOut, allowedOut) },
      };
      let resp: NormalizedResponse;
      try {
        resp = await completeFn(cappedReq, entry, ctx);
      } catch (e) {
        acct.budget.release(reservation);
        throw e;
      }
      const { usage, substituted } = normalizeUsage(resp.usage, cappedReq, resp.text, resp.tool_calls);
      resp.usage = usage;
      if (substituted) {
        callbacks?.onEvent?.("usage_estimated", {
          trace_id: acct.traceId,
          agent_id: ctx.agent_id,
          task_id: ctx.task_id,
          alias: acct.alias,
        });
      }
      const recorded = acct.budget.settle(acct.config, reservation, usage, false, acct.isFallback);
      if (recorded.overshoot_tokens > 0 || recorded.overshoot_cost > 0) {
        callbacks?.onEvent?.("budget_overspend", {
          trace_id: acct.traceId,
          agent_id: ctx.agent_id,
          task_id: ctx.task_id,
          alias: acct.alias,
          reserved_tokens: reservation.tokens,
          actual_tokens: usage.input_tokens + usage.output_tokens,
          overshoot_tokens: recorded.overshoot_tokens,
          overshoot_cost: recorded.overshoot_cost,
        });
      }
      if (recorded.crossed80) callbacks?.onBudgetThreshold?.(80, acct.budget.snapshot(acct.config));
      if (recorded.crossed95) callbacks?.onBudgetThreshold?.(95, acct.budget.snapshot(acct.config));
      totals.input_tokens += usage.input_tokens;
      totals.output_tokens += usage.output_tokens;
      totals.cached += usage.cached_input_tokens ?? 0;
      totals.written += usage.cache_write_tokens ?? 0;
      totals.cost = Number((totals.cost + recorded.cost).toFixed(4));
      totals.calls += 1;
      if (usage.estimated) totals.estimated = true;
      return resp;
    };

    const wantsJson = baseReq.response_format?.type === "json";
    const schema = baseReq.response_format?.schema;

    // Select structured output strategy ladder (PROVIDER_ADAPTERS.md §5)
    let strategy = "text";
    const req = structuredClone(baseReq);
    const SUBMIT_TOOL = "__submit_structured_output";

    // Forcing the submit tool (or a native response format) would stop the model
    // from ever calling the task's own tools. Offer both and let it choose.
    if (!caps.tool_calling) delete req.tools;
    const usesTools = Boolean(req.tools?.length && callbacks?.toolExecutor);

    if (wantsJson) {
      if (usesTools && schema) {
        strategy = "tool_submit";
        delete req.response_format;
        req.tools = [
          ...req.tools!,
          { name: SUBMIT_TOOL, description: "Submit the final JSON output when the task is finished.", input_schema: schema },
        ];
        req.tool_choice = "auto";
        req.system += `\n\nWhen the task is finished, call ${SUBMIT_TOOL} once with the final JSON output.`;
      } else if (caps.structured_output === "native_schema" && schema) {
        strategy = "native_schema";
      } else if (caps.tool_calling && schema) {
        strategy = "tool_forced";
        req.tools = [
          ...(req.tools ?? []),
          { name: SUBMIT_TOOL, description: "Submit the final JSON output matching the schema.", input_schema: schema },
        ];
        req.tool_choice = { name: SUBMIT_TOOL };
        req.response_format = { type: "json" }; // The tool carries the schema.
      } else if (caps.structured_output === "json_mode" || caps.structured_output === "native_schema") {
        strategy = "json_mode";
      } else {
        strategy = "prompt_only";
      }
      if (strategy === "json_mode" || strategy === "prompt_only") {
        // The provider won't enforce the schema, so the model has to read it.
        if (schema) {
          req.system += "\n\nYour reply must match this JSON Schema:\n" + JSON.stringify(schema);
          req.response_format = { type: "json" }; // The text carries the schema.
        }
        req.system += "\n\nRespond with ONLY valid JSON. No markdown code fences, no preamble, no trailing commentary.";
      }
    }

    // Server-side tool loop (capped at max_tool_iterations)
    let response = await callModel(req);
    let iterations = 0;

    while (
      response.tool_calls.length > 0 &&
      callbacks?.toolExecutor &&
      !(strategy === "tool_submit"
        ? response.tool_calls.every((tc) => tc.name === SUBMIT_TOOL)
        : strategy.startsWith("tool_") && response.tool_calls.some((tc) => tc.name === SUBMIT_TOOL))
    ) {
      iterations += 1;
      if (iterations > limits.max_tool_iterations) {
        throw new SwarmAdapterError({
          code: "invalid_request",
          message: `Exceeded max_tool_iterations (${limits.max_tool_iterations}).`,
          retryable: false,
        });
      }
      if (ctx.abort.aborted) throw abortedError();

      // Messages sent along with the report don't need another turn, unless one fails or a teammate has news.
      const sent = new Map<ToolCall, unknown>();
      let news: string | undefined;
      const others = response.tool_calls.filter((tc) => tc.name !== SUBMIT_TOOL);
      if (strategy === "tool_submit" && others.length === response.tool_calls.length - 1 && others.every((tc) => callbacks.sendsOnly?.(tc))) {
        for (const tc of others) sent.set(tc, await callbacks.toolExecutor(tc));
        if (ctx.abort.aborted) throw abortedError();
        news = callbacks.peerDigest?.() ?? "";
        if (!news && [...sent.values()].every((r) => !(r as { error?: unknown } | undefined)?.error)) {
          response = { ...response, tool_calls: response.tool_calls.filter((tc) => tc.name === SUBMIT_TOOL) };
          break;
        }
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
            ...(tc.signature ? { signature: tc.signature } : {}),
          })),
        ],
      });

      for (const tc of response.tool_calls) {
        // A report sent alongside other calls was written before their results
        // existed. Run those calls and ask for the report again.
        const result = strategy === "tool_submit" && tc.name === SUBMIT_TOOL
          ? { ok: false, error: "Not accepted. Submit on its own, after you have read the results of your other tool calls." }
          : sent.has(tc) ? sent.get(tc) : await callbacks.toolExecutor(tc);
        req.messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }],
        });
      }

      const peerData = news ?? callbacks.peerDigest?.();
      if (peerData) req.messages.push({ role: "user", content: [{ type: "text", text: peerData }] });

      // Leave room to report instead of losing the work to the iteration cap.
      if (strategy === "tool_submit" && iterations === limits.max_tool_iterations) req.tool_choice = { name: SUBMIT_TOOL };
      response = await callModel(req);
    }

    if (!wantsJson) {
      return { response, strategy, usage: aggregateUsage(totals), cost: totals.cost, model_calls: totals.calls };
    }

    // Extract & validate JSON; repair once on the same model if malformed
    const extractAndCheck = (resp: NormalizedResponse): { ok: true; data: unknown } | { ok: false; err: string } => {
      let candidate: unknown = undefined;
      if (callbacks?.inspectDecision && resp.tool_calls.some(tc => tc.name !== SUBMIT_TOOL)) {
        // None were offered, so nothing ran.
        throw new InvalidDecision("No tools are available. Return the decision only.", "schema");
      }
      if (callbacks?.inspectDecision && resp.tool_calls.length > 1) {
        for (const call of resp.tool_calls) callbacks.inspectDecision(call.input);
        throw new InvalidDecision("Submit exactly one decision.", "batch");
      }
      if (strategy === "tool_submit" && resp.tool_calls.some((tc) => tc.name !== SUBMIT_TOOL)) {
        return { ok: false, err: `Call only ${SUBMIT_TOOL}. The other tool calls did not run.` };
      }
      if (strategy.startsWith("tool_")) {
        const forced = resp.tool_calls.find((tc) => tc.name === SUBMIT_TOOL);
        if (forced) candidate = forced.input;
      }
      if (candidate === undefined) {
        if (typeof resp.json === "string") {
          try {
            candidate = JSON.parse(stripCodeFencesAndExtractJson(resp.json));
          } catch {
            candidate = undefined;
          }
        } else if (resp.json !== undefined) {
          candidate = resp.json;
        }
      }
      if (candidate === undefined) {
        const cleaned = stripCodeFencesAndExtractJson(resp.text);
        if (!cleaned) {
          return { ok: false, err: "Empty response; no JSON content found." };
        }
        try {
          candidate = JSON.parse(cleaned);
        } catch (e) {
          return { ok: false, err: `JSON parse error: ${(e as Error).message}` };
        }
      }
      if (schema) {
        callbacks?.inspectDecision?.(candidate);
        // A parsed integration request for rework may lack valid targets.
        // Correct those fields without letting repair authorize delivery.
        const action = (candidate as { action?: unknown } | null)?.action;
        if (ctx.tier === "orchestrator" && action === "rework") {
          const condition = schema.if as { properties?: { action?: { const?: unknown } } } | undefined;
          const required = (schema.then as { required?: unknown } | undefined)?.required;
          if (condition?.properties?.action?.const === "rework" && Array.isArray(required) && required.includes("rework")) {
            decision.reworkRequired = true;
          }
        }
        if (decision.reworkRequired && action !== "rework") {
          return { ok: false, err: 'Integration repair must preserve action "rework".' };
        }
        const check = this.validateSchema(callbacks?.replySchema ?? schema, candidate);
        if (!check.ok) return { ok: false, err: `Schema validation error: ${check.errors}` };
      }
      return { ok: true, data: candidate };
    };

    if (callbacks?.inspectDecision) {
      acct.decisionUsage = { usage: aggregateUsage(totals), cost: totals.cost };
    }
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
      return {
        response,
        parsed_json: firstCheck.data,
        strategy,
        usage: aggregateUsage(totals),
        cost: totals.cost,
        model_calls: totals.calls,
      };
    }

    if (callbacks?.inspectDecision) throw new InvalidDecision(firstCheck.err, "schema");
    // Re-prompt once on the same model with the exact parse/validation error
    const repairReq = structuredClone(req);
    if (strategy === "tool_submit") repairReq.tool_choice = { name: SUBMIT_TOOL };
    const actionNote = decision.reworkRequired ? ' Preserve action "rework" and correct the rework targets.' : "";
    const truncationNote =
      response.stop_reason === "max_tokens"
        ? " Your previous output was truncated at the token limit; respond concisely so the JSON fits."
        : "";
    repairReq.messages.push(
      { role: "assistant", content: [{ type: "text", text: response.text || JSON.stringify(response.tool_calls) }] },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `Your previous output failed validation:\n${firstCheck.err}\nReturn ONLY corrected valid JSON matching the required schema. No markdown fences or prose.${actionNote}${truncationNote}`,
          },
        ],
      }
    );
    const repairedResp = await callModel(repairReq);
    const secondCheck = extractAndCheck(repairedResp);
    if (secondCheck.ok) {
      repairedResp.json = secondCheck.data;
      callbacks?.onEvent?.("output_repaired", {
        agent_id: ctx.agent_id,
        task_id: ctx.task_id,
        alias: entry.alias,
        first_error: firstCheck.err,
      });
      return {
        response: repairedResp,
        parsed_json: secondCheck.data,
        strategy,
        repaired: true,
        usage: aggregateUsage(totals),
        cost: totals.cost,
        model_calls: totals.calls,
      };
    }

    throw new SwarmAdapterError({
      code: "output_malformed",
      message: `Output failed validation after repair attempt: ${secondCheck.err}`,
      retryable: false,
    });
  }
}

function aggregateUsage(totals: {
  input_tokens: number;
  output_tokens: number;
  cached: number;
  written: number;
  estimated: boolean;
}): Usage {
  return {
    input_tokens: totals.input_tokens,
    output_tokens: totals.output_tokens,
    ...(totals.cached ? { cached_input_tokens: totals.cached } : {}),
    ...(totals.written ? { cache_write_tokens: totals.written } : {}),
    ...(totals.estimated ? { estimated: true } : {}),
  };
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
