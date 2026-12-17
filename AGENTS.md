# AGENTS.md

Instructions and repository context for AI coding agents working on Building blocks (`building-blocks`).

## What This Repo Is

Building blocks (`building-blocks`) is a TypeScript (ESM, `NodeNext`) stdio MCP server implementing a 3-tier role-adaptive multi-agent swarm (**Orchestrator → Team Leads → Specialists**) with multi-provider model routing, layered role prompts (L0–L7), written interface contracts, and a shared blackboard.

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
| `src/server.ts` | Thin MCP wiring (`McpServer`, `ResourceTemplate`, `zod` schemas) for 15 tools, 12 resources, 3 prompts |
| `src/types.ts` | All shared TypeScript interfaces, error taxonomy, and `SwarmAdapterError` |
| `src/security.ts` | `validateApiKeyEnvName`, `readApiKey`, `redactSecrets`, `buildDataDisclosure` |
| `src/adapters/` | `ProviderAdapter` implementations (`inherit`, `anthropic`, `openai`, `google`, `openai_compatible`, `mock`) and `AdapterRegistry` |
| `src/profiles/` | 7 built-in `RoleProfile`s (`builtins.ts`), classifier & adaptive planner (`registry.ts`), worked knight example (`examples.ts`) |
| `src/prompts/assembler.ts` | L0–L7 prompt builders, unknown-domain meta-prompt, `SPECIALIST_ENVELOPE_SCHEMA`, prompt adapter hook |
| `src/routing/router.ts` | `normalizeSwarmConfig`, 7-point `validateConfig`, `detectFallbackCycles`, `resolve`, `validateAssistedPlan` |
| `src/routing/pipeline.ts` | `BudgetTracker`, `ConcurrencyScheduler`, `CallPipeline` (strategy ladder, Ajv validation, 1x repair, tool loop, retries/fallbacks) |
| `src/swarm/coordinator.ts` | `SwarmCoordinator` state machine, blackboard, contracts, messaging enforcement, spawning, dispatch, review, merge, checkpoints |
| `tests/` | `routing.test.ts`, `pipeline.test.ts`, `coordinator-and-mcp.test.ts` (uses Node's `node:test` + `node:assert/strict`) |

## Non-Negotiable Invariants

1. **ESM `.js` extensions**: `tsconfig.json` uses `moduleResolution: "NodeNext"`. Every relative import in `src/` and `tests/` must end in `.js`.
2. **Ajv ESM interop**: Keep the `AjvCtor` default-export unwrap pattern in `src/routing/pipeline.ts` so Ajv works cleanly under both `tsx` and compiled Node ESM.
3. **Never accept or leak raw secrets**:
   - `api_key_env` holds an env var **name** only, validated via `validateApiKeyEnvName`.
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
   - Budgets: warn at 80%, freeze `optional: true` work at 95%, reject at 100%.
   - Always validate JSON responses with Ajv after every structured-output strategy rank, and repair at most once on the same model before escalating.
9. **Thin MCP server layer**: Put business logic in `SwarmCoordinator`, `ModelRouter`, or `CallPipeline`, not inside tool callbacks in `src/server.ts`.

## Testing Rules

- Do not make live network calls in `tests/`. Use `MockAdapter` and `InMemoryTransport`.
- When adding a new built-in profile, update the expected profile count in `tests/coordinator-and-mcp.test.ts` and the table in `README.md`.
- When adding a new MCP tool, update the tool-list assertion in `tests/coordinator-and-mcp.test.ts` and `README.md`.
