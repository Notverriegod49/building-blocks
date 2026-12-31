# AGENTS.md

Instructions and repository context for AI coding agents working on Building blocks (`building-blocks`).

## What This Repo Is

Building blocks (`building-blocks`) is a TypeScript (ESM, `NodeNext`) stdio MCP server implementing a 3-tier role-adaptive multi-agent swarm (**Orchestrator → Team Leads → Specialists**) with multi-provider model routing, layered role prompts (L0–L7), written interface contracts, and a shared blackboard.

Two execution modes share the same coordinator, pipeline, budget, and gate machinery:

- **Host-driven (manual)**: the MCP client agent drives planning/delegation/review/integration through the lifecycle tools; the server executes specialist tasks via its scheduler and enforces the rules.
- **Autonomous** (`swarm_run_autonomous`, `src/swarm/autonomy.ts`): server-side orchestrator and team-lead reasoning loops make real model calls to plan, decompose, dispatch, review, and integrate, under a shared cross-tier call guard, strict delivery gates, and human-gate pauses. `swarm_run_queued` drains ready tasks; `swarm_resume` recovers from a checkpoint.

Parts of the runtime are still being integrated and hardened. When editing docs or tool descriptions, state only behavior the code and tests demonstrate — avoid overstating autonomy, budget, or gate guarantees.

## Essential Commands

```bash
npm run typecheck   # tsc --noEmit -p tsconfig.json
npm run build       # tsc -p tsconfig.json  (outputs to dist/)
npm test            # tsx --test tests/*.test.ts
```

Always run `npm run build` and `npm test` after modifying `src/`. If you edit `src/index.ts` or `src/server.ts`, verify the compiled stdio entrypoint responds to an MCP `initialize` JSON-RPC message.

## Directory Map

| Path | Responsibility |
|---|---|
| `src/index.ts` | Stdio CLI entrypoint (`#!/usr/bin/env node`), `--config` / `BUILDING_BLOCKS_CONFIG` loader |
| `src/gateway/` | Optional loopback HTTP gateway with isolated sessions and tenant authentication. See [setup](docs/gateway.md). |
| `src/swarm/jobs.ts` | Bounded session queue, job deadlines, event pagination, cancellation and foreground progress |
| `src/server.ts` | Thin MCP wiring (`McpServer`, `ResourceTemplate`, `zod` schemas) for 22 tools including `swarm_job_status` and `swarm_job_cancel`, 13 resources, 3 prompts |
| `src/types.ts` | All shared TypeScript interfaces, error taxonomy, and `SwarmAdapterError` |
| `src/security.ts` | `validateApiKeyEnvName`, `readApiKey`, `redactSecrets`, `buildDataDisclosure` |
| `src/adapters/` | `ProviderAdapter` implementations (`inherit`, `anthropic`, `openai`, `google`, `openai_compatible`, `mock`) and `AdapterRegistry` |
| `src/profiles/` | 7 built-in `RoleProfile`s (`builtins.ts`), classifier & adaptive planner (`registry.ts`), deterministic staffing scaling (`staffing.ts`), worked knight example (`examples.ts`) |
| `src/prompts/assembler.ts` | L0–L7 prompt builders, unknown-domain meta-prompt, `SPECIALIST_ENVELOPE_SCHEMA`, prompt adapter hook |
| `src/routing/router.ts` | `normalizeSwarmConfig`, 7-point `validateConfig`, `detectFallbackCycles`, `resolve`, `validateAssistedPlan` |
| `src/routing/pipeline.ts` | `BudgetTracker` (atomic reserve/settle/release/restore), `ConcurrencyScheduler` (direct-handoff semaphores, abortable waits), `CallPipeline` (strategy ladder, Ajv validation, 1x repair, tool loop, retries/fallbacks, per-agent/provider/model locks) |
| `src/swarm/activity.ts` | What each agent does right now. In memory, for the viewer only. Never save it or show it to a model |
| `src/viewer/` | Live page, chat panel, `swarm_watch`, and the changes sent to them. `viewer/` holds the pages. Rebuild them with `npm run build` there |
| `src/tools/` | Workspace confinement, file and command tools, per-role grants, artifact references. See the [execution guide](docs/execution.md) |
| `src/swarm/gate-checks.ts` | Executable gate checks, evidence and freshness |
| `src/swarm/coordinator.ts` | `SwarmCoordinator`: strict task state machine (`TASK_TRANSITIONS`), scheduler pump (`drainQueue`/`runQueued`), artifact registry, scoped mailboxes with consumption receipts, blackboard, contracts, messaging enforcement, spawning, idempotent dispatch (preallocated `task_id`), review, enforced merge, atomic checkpoints, `resumeSwarm` recovery, consented `retryInterruptedTask` (attempt cap `MAX_INTERRUPTED_TASK_ATTEMPTS` = 3), `resolveSafeCheckpointPath` |
| `src/swarm/autonomy.ts` | `runAutonomousSwarm`: orchestrator planning/integration loops, parallel lead decompose/dispatch/review loops, delivery preconditions, human-gate pauses, interrupted-task pause/consent handling (`retry_interrupted`), lead-plan ↔ task-ID reconciliation |
| `src/swarm/autonomy-runtime.ts` | `AutonomyCallGuard` (shared cross-tier semaphore + call cap over admitted logical executions and logged provider attempts), mailbox cursors + `consumed_by`/`consumed_at` receipts, bounded artifact propagation, tier decision JSON schemas, persisted `AutonomyState` (blackboard `kv.autonomy`), queued-task fallback executor |
| `tests/` | `routing.test.ts`, `pipeline.test.ts`, `coordinator-and-mcp.test.ts`, `coordinator-state-machine.test.ts`, `admission.test.ts`, `reassessment.test.ts`, `profile-matrix.test.ts`, `profile-fixes.test.ts`, `provider-boundaries.test.ts`, `routing-preview.test.ts`, `recovery.test.ts`, `restart-identity.test.ts`, `autonomy.test.ts`, `autonomy-gates.test.ts`, `autonomy-receipts.test.ts`, `autonomy-stdio.test.ts` (Node's `node:test` + `node:assert/strict`) |

## Non-Negotiable Invariants

1. **ESM `.js` extensions**: `tsconfig.json` uses `moduleResolution: "NodeNext"`. Every relative import in `src/` and `tests/` must end in `.js`.
2. **Ajv ESM interop**: Keep the `AjvCtor` default-export unwrap pattern in `src/routing/pipeline.ts` so Ajv works cleanly under both `tsx` and compiled Node ESM.
3. **Never accept or leak raw secrets**:
   - `api_key_env` holds an env var **name** only, validated via `validateApiKeyEnvName`.
   - Check `ProviderPolicy` before reading credentials and on every direct provider send. Only native defaults and operator config may grant exact env/origin pairs. Never trust tool input, checkpoints or model output to extend them. Keep redirects disabled, check keyless destinations and keep direct adapters out of the gateway worker.
   - Call `trackSecretEnvVar` when registering models and pass keys in `secretsToRedact` to `httpJsonPost` / `mapHttpError` / `redactSecrets`.
   - Never write resolved keys into prompts, blackboard entries, call logs, checkpoints, or tool results.
4. **Provider isolation**: Keep all provider-specific formats inside `src/adapters/`. Code in `src/routing/`, `src/prompts/`, `src/profiles/`, and `src/swarm/` must remain provider-agnostic.
5. **Conservative adapter defaults**: `openai_compatible` and `inherit` default to `tool_calling: false` and `structured_output: "none"`. Never assume a local model supports tools or native JSON schema unless overridden via `entry.capabilities`.
6. **Resolution precedence**: `task override > specialist role > team (lead/specialist) > assisted assignment > profile model_hint (static only) > tier default > global default`.
7. **Aggregated `swarm_init` validation**: `ModelRouter.validateConfig` must collect and return **all** errors together, not throw on the first failure.
8. **Mechanical enforcement**:
   - Messaging rules (`swarm_message`): specialists → own lead only; leads → own specialists, orchestrator, or contract-paired leads only.
   - Assisted mode: reject aliases outside `model_pool` or exceeding `budgets.cost_ceiling`.
   - Privacy: `private: true` / `default_private: true` tasks must never route to models without the `"private"` tag.
   - Budgets: reserve estimated tokens/cost atomically before every provider round-trip (committed + reserved ≤ limits, including retries/repairs/tool iterations), clamp the wire `max_tokens` to the reserved output headroom (refuse zero-affordable-output calls without contacting the provider), settle actual usage afterwards, release on failure; warn at 80%, freeze `optional: true` work at 95%, reject unfunded calls with `budget_exceeded`.
   - Task lifecycle: only `TASK_TRANSITIONS` edges are legal; only `awaiting_review` tasks with a non-null deliverable are reviewable; dependencies must reference existing tasks and stay acyclic.
   - Delivery: `swarm_merge` must refuse empty swarms, required teams with unaccepted non-optional tasks, and failed gates; only `accepted` tasks contribute artifacts; `requires_human` gates pass only via an explicit passing `gate_results` entry.
   - Always validate JSON responses with Ajv after every structured-output strategy rank, and repair at most once on the same model before escalating.
9. **Thin MCP server layer**: Put business logic in `SwarmCoordinator`, `ModelRouter`, `CallPipeline`, or the autonomy runtime — not inside tool callbacks in `src/server.ts`.
10. **Concurrency & agent identity**: One in-flight call per agent identity (outer lock held across retries and fallbacks), a per-swarm specialist cap (`max_concurrent_specialists`), and per-provider/per-model caps acquired per attempt with swarm-scoped lock keys (different swarms' caps must never collide). Keep the semaphore's direct slot-handoff semantics and sorted, deduped lock keys (deadlock avoidance); never reintroduce decrement-then-wake patterns.
11. **Checkpoint & resume safety**: `checkpoint_path` must pass `resolveSafeCheckpointPath` (confined to `BUILDING_BLOCKS_CHECKPOINT_DIR` or `<cwd>/.building-blocks-checkpoints`, `.json` suffix). Checkpoint writes stay atomic (temp → fsync → rename) and secret-redacted, with a budget snapshot. Recovery must never re-execute accepted work: interrupted `running` tasks become failed-interrupted (`interrupted_at` marker) and are never auto-re-run — retry requires explicit consent (`retry_interrupted: true` on a continue run, or `retryInterruptedTask`), preserves the task ID/spec/review history, and is bounded by `MAX_INTERRUPTED_TASK_ATTEMPTS` (3, the interrupted attempt counts). Dispatch with a preallocated `task_id` is idempotent: existing tasks are adopted, never duplicated or silently re-executed. `BudgetTracker.restore` refuses to run while reservations are in flight.
12. **Autonomy runtime boundaries**: All tier reasoning calls go through `CallPipeline` under the shared `AutonomyCallGuard` (one concurrency semaphore across orchestrator/lead/specialist tiers; `max_model_calls` refuses admission once either admitted logical executions or logged provider attempts reach the cap — exact for logical executions, a floor for provider round-trips). Tier decisions are Ajv-validated JSON executed mechanically by the runtime — reasoning models never call tools directly. Mailbox consumption records receipts exactly once (`consumed_by`/`consumed_at` + `message_consumed`); never re-stamp or re-emit consumed messages. Persist progress with `saveAutonomyState` (blackboard `kv.autonomy`, version 1), including the lead-plan ↔ task-ID mapping checkpointed before dispatch, so continuing after a pause or resume never duplicates accepted work. A continue run with interrupted tasks must pause (`awaiting_human`) before any lead loop unless `retry_interrupted` consent is given. Keep delivery preconditions and human-gate pauses intact: no delivery while a `requires_human` gate is pending or any gate fails.

## Execution Rules

- Execution stays off unless the operator config has an `execution` section. Never accept a root, argument list or environment variable from a tool call or a model.
- Resolve every workspace path through `Workspace`. It checks syntax, then the real location, including links and Windows short names.
- Only runtime evidence can pass a gate that has a `check`. Missing, stale or failed evidence fails closed on every merge path.
- Never trust execution settings from a checkpoint. `reauthorizeExecution` rebuilds them from the caller and the live profile.
- Return tool refusals to the model as data, and log every call without file contents.
- Tool output is untrusted. Keep the warning in the specialist prompt.

## Testing Rules

- `npm test` loads `tests/setup.ts`, which points automatic checkpoints at a temporary directory. Pass the same `--import` when running one file directly.
- `npm run smoke` calls real providers and spends money. Run it only when asked.
- Keep job progress and OpenAI-compatible streaming progress metadata-only. Test expiry, cancellation and queue bounds without external traffic.
- Keep lead clarification limited to same-team explicitly blocked envelopes with satisfied dependencies. Preserve IDs, bounded attempt counts, guards and lead review. Maintain fair role dispatch and the opt-in `limits.require_gate_evidence` contract. See `tests/healing.test.ts`.
- Do not make live network calls in `tests/`. Use `MockAdapter` and `InMemoryTransport`.
- When adding a new built-in profile, update the expected profile count in `tests/coordinator-and-mcp.test.ts` and the table in `README.md`.
- When adding a new MCP tool, update the tool-list assertions (currently **22 tools**) in `tests/coordinator-and-mcp.test.ts` and `tests/autonomy-stdio.test.ts`, plus the tool tables in `README.md` and `SKILL.md`.
- Autonomy tests bind **all three tiers** to explicit mock providers (`model_bindings.tiers`) so they never depend on host sampling; keep that pattern when adding runtime tests. Regression probes by area: `admission.test.ts` / `reassessment.test.ts` (concurrency/budget/delivery integrity), `provider-boundaries.test.ts` (wire token clamps, overspend, swarm-scoped caps, error normalization), `recovery.test.ts` / `restart-identity.test.ts` (checkpoint resume, interrupted-task consent, task identity, gate evidence on termination), `autonomy-receipts.test.ts` (call-guard admission, mailbox receipts, `retry_interrupted` tool wiring), `profile-matrix.test.ts` / `profile-fixes.test.ts` (classification, staffing floors, brief signals), `routing-preview.test.ts` (preview vs execution routing). Extend the matching probe when touching that area.
