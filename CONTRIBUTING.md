# Contributing to `Building-Blocks-MCP`

Thank you for your interest in contributing to `Building-Blocks-MCP`! Whether you are fixing a bug, adding a domain role profile, implementing a new model provider adapter, strengthening tests, or improving documentation, this guide explains how to get started and how changes are reviewed.

---

## Table of Contents

- [Community & Code of Conduct](#community--code-of-conduct)
- [Ways to Contribute](#ways-to-contribute)
- [Reporting Bugs](#reporting-bugs)
- [Suggesting Features](#suggesting-features)
- [Reporting Security Issues](#reporting-security-issues)
- [Development Setup](#development-setup)
- [Architecture & Where to Make Changes](#architecture--where-to-make-changes)
- [Coding Standards & Invariants](#coding-standards--invariants)
- [Extension Guides](#extension-guides)
  - [Adding a Built-In Role Profile](#adding-a-built-in-role-profile)
  - [Adding a Provider Adapter](#adding-a-provider-adapter)
  - [Adapter Conformance Checklist](#adapter-conformance-checklist)
  - [Adding an MCP Tool, Resource, or Prompt](#adding-an-mcp-tool-resource-or-prompt)
  - [Modifying Routing, Budgets, or Prompt Layers](#modifying-routing-budgets-or-prompt-layers)
- [Testing Guidelines](#testing-guidelines)
- [Git Workflow & Commit Conventions](#git-workflow--commit-conventions)
- [Pull Request Checklist](#pull-request-checklist)
- [Review Process](#review-process)
- [License](#license)

---

## Community & Code of Conduct

- Be respectful, constructive, and direct. Critique code and design choices, never people.
- Keep discussions focused on concrete behavior, reproduction steps, and trade-offs.
- Harassment, abusive language, or bad-faith behavior is not welcome.

---

## Ways to Contribute

- **Bug fixes**: Edge cases in model routing, JSON repair, concurrency scheduling, messaging rules, or provider error mapping.
- **Role profiles**: New realistic built-in domain profiles (with authentic departmental splits, handoffs, and complexity staffing floors).
- **Provider adapters**: Adapters for additional model APIs, gateways, or local runtimes implementing `ProviderAdapter`.
- **Tests**: Unit tests, adapter conformance coverage, and end-to-end MCP lifecycle tests using `MockAdapter` and `InMemoryTransport`.
- **Documentation**: Clarifications in `README.md`, `SKILL.md`, `AGENTS.md`, or worked examples in `src/profiles/examples.ts`.

---

## Reporting Bugs

Before opening an issue, check existing open issues to avoid duplicates. When filing a bug report, include:

1. **Summary**: What happened vs. what you expected.
2. **Environment**: OS, Node.js version (`node --version`), MCP client (e.g., Claude Desktop, Cursor, T3 Code), and `Building-Blocks-MCP` commit/version.
3. **Minimal reproduction**: Exact tool call arguments (with `skip_validation_pings: true` or a mock config if possible).
4. **Error output**: Exact JSON error or stack trace. **Never paste real API keys, bearer tokens, or private prompts.**

---

## Suggesting Features

For significant changes (new MCP tools, breaking schema changes, new coordination mechanics), open an issue first describing:

- The problem or workflow gap you are trying to solve.
- The proposed API/schema shape and defaults.
- Any backward-compatibility or security implications.
- Why the feature belongs in `Building-Blocks-MCP` rather than a custom profile or external tool.

---

## Reporting Security Issues

If you discover a vulnerability (such as secret leakage in logs/errors/checkpoints, privacy-tag bypass, messaging-channel bypass, or unsafe external input handling):

- **Do not** open a public issue with exploit details or leaked credentials.
- Report it privately via GitHub's **Security Advisories** (if enabled) or contact the repository maintainer directly (`@Notverriegod49`).
- Include reproduction steps, affected files, and a suggested fix if you have one.

---

## Development Setup

### Prerequisites

- **Node.js `>= 20.0.0`** (required for built-in `fetch`, `AbortController`, and `node:test`)
- **npm** (bundled with Node.js)

### Clone & install

```bash
git clone https://github.com/Notverriegod49/Building-Blocks-MCP.git
cd Building-Blocks-MCP
npm install
```

### Available scripts

| Command | Purpose |
|---|---|
| `npm run typecheck` | Run TypeScript strict type-checking without emitting files (`tsc --noEmit`) |
| `npm run build` | Compile `src/` into `dist/` (ESM + `.d.ts` + sourcemaps) |
| `npm test` | Run all tests under `tests/*.test.ts` using `tsx --test` |
| `npm start` | Start the compiled stdio MCP server (`node dist/index.js`) |

---

## Architecture & Where to Make Changes

| If you are changing... | Edit | Also update |
|---|---|---|
| Shared data structures or error codes | `src/types.ts` | Affected modules & tests |
| Secret validation, redaction, data disclosure | `src/security.ts` | `tests/routing.test.ts` |
| Provider HTTP/transport translation | `src/adapters/<provider>.ts` | `src/adapters/index.ts`, `tests/pipeline.test.ts`, `README.md` |
| Built-in role profiles & staffing floors | `src/profiles/builtins.ts` | `tests/coordinator-and-mcp.test.ts`, `README.md` |
| Domain classifier or adaptive plan builder | `src/profiles/registry.ts` | `tests/coordinator-and-mcp.test.ts` |
| Worked example plans | `src/profiles/examples.ts` | `src/server.ts` (if adding a resource) |
| L0–L7 prompt templates or meta-prompt | `src/prompts/assembler.ts` | `SKILL.md` / `README.md` if contract changes |
| Precedence, validation checklist, assisted mode | `src/routing/router.ts` | `tests/routing.test.ts` |
| Budgets, semaphore, strategy ladder, retries | `src/routing/pipeline.ts` | `tests/pipeline.test.ts` |
| Lifecycle, blackboard, contracts, messaging | `src/swarm/coordinator.ts` | `tests/coordinator-and-mcp.test.ts` |
| MCP tool/resource/prompt schemas | `src/server.ts` | `tests/coordinator-and-mcp.test.ts`, `README.md`, `SKILL.md` |

---

## Coding Standards & Invariants

1. **Strict TypeScript & ESM**: `tsconfig.json` enforces `"strict": true` with `"module": "NodeNext"` and `"moduleResolution": "NodeNext"`. Avoid `any`; prefer narrow types or `unknown` with runtime guards.
2. **Explicit `.js` extensions on relative imports**: Always write `import { x } from "./foo.js";` in both `src/` and `tests/` so compiled ESM runs natively in Node.js.
3. **Minimal dependencies**: Do not add heavy vendor SDKs when built-in `fetch` and `AbortController` suffice.
4. **Zero secret leakage**:
   - Credentials are referenced **only** by environment variable name (`api_key_env`), validated via `validateApiKeyEnvName`.
   - Call `trackSecretEnvVar` on registration and pass resolved keys in `secretsToRedact` to `httpJsonPost`, `mapHttpError`, and `redactSecrets`.
   - Never write resolved keys into prompts, blackboard entries, call logs, checkpoints, or tool results.
5. **Provider isolation**: Keep all provider-specific payloads, headers, and message-role rules strictly inside `src/adapters/`. Layers above adapters must remain provider-agnostic.
6. **Conservative capability defaults**: Default unknown/local adapters (`openai_compatible`, `inherit`) to `tool_calling: false` and `structured_output: "none"`. Let users opt in via `entry.capabilities`.
7. **Ajv ESM interop**: Preserve the `AjvCtor` default-export unwrap in `src/routing/pipeline.ts` so both `tsx` and compiled `node dist/index.js` work reliably.
8. **Mechanical enforcement**: Budgets, concurrency caps, messaging channels, privacy routing, assisted-mode pools, and JSON Schema validation must be enforced in TypeScript code—not only via prompt instructions.
9. **Thin MCP layer**: Keep business logic inside `SwarmCoordinator`, `ModelRouter`, or `CallPipeline`. `src/server.ts` should only validate inputs with `zod`, delegate, and format JSON responses.
10. **Aggregated validation**: `ModelRouter.validateConfig` must report **all** configuration errors together rather than throwing on the first failure.

---

## Extension Guides

### Adding a Built-In Role Profile

1. Add a `RoleProfile` object to `BUILTIN_PROFILES` in `src/profiles/builtins.ts`:
   - Use a descriptive snake_case `profile_id` (e.g., `hardware_engineering`).
   - Provide `domain`, `description`, `keywords`, `orchestrator_title`, and `orchestrator_persona`.
   - Define `team_templates` (core + optional departments) and `cross_cutting_teams` (QA/review/compliance).
   - Give every specialist role a clear `role_id`, `title`, `persona`, `skills`, `typical_tasks`, `outputs`, and optional capability-tag `model_hint` (`code`, `long_context`, `vision`, `reasoning`, `general`, `cheap`). **Never** hard-code provider or model IDs in a profile.
   - Define `produces` and `consumes` so `synthesizeContracts` can wire cross-team contracts automatically.
   - Define `integration_order`, `acceptance_gates`, and `min_staffing` floors for `S`, `M`, `L`, and `XL`.
2. If the profile has optional teams that should auto-enable based on brief keywords, add a rule in `shouldIncludeOptionalTeam` (`src/profiles/registry.ts`).
3. Update the profile count check in `tests/coordinator-and-mcp.test.ts` and the table in `README.md`.

### Adding a Provider Adapter

1. Create `src/adapters/<provider>.ts` implementing `ProviderAdapter` from `src/types.ts`:

```ts
import type {
  CallContext,
  Capabilities,
  ModelEntry,
  NormalizedError,
  NormalizedRequest,
  NormalizedResponse,
  ProviderAdapter,
  ValidationResult,
} from "../types.js";
import { CONSERVATIVE_CAPABILITIES, mapHttpError, mergeCapabilities } from "./base.js";

export class MyProviderAdapter implements ProviderAdapter {
  readonly id = "my_provider";

  async validate(entry: ModelEntry): Promise<ValidationResult> {
    if (!entry.model) return { ok: false, error: "Requires 'model'." };
    return { ok: true };
  }

  capabilities(entry: ModelEntry): Capabilities {
    return mergeCapabilities({ ...CONSERVATIVE_CAPABILITIES }, entry);
  }

  async complete(req: NormalizedRequest, entry: ModelEntry, ctx: CallContext): Promise<NormalizedResponse> {
    // Translate NormalizedRequest, call httpJsonPost honoring ctx.timeout_ms & ctx.abort,
    // populate usage (set estimated: true if omitted), and map errors without leaking keys.
    throw new Error("Not implemented");
  }

  mapError(err: unknown): NormalizedError {
    return mapHttpError(err);
  }
}
```

2. Register the adapter in `createDefaultAdapterRegistry` (`src/adapters/index.ts`) and re-export it.
3. Verify your adapter against the conformance checklist below and add offline tests in `tests/pipeline.test.ts`.
4. Document its default capabilities and auth env var in `README.md`.

### Adapter Conformance Checklist

Every provider adapter should satisfy these 10 checks:

| # | Check | Pass Condition |
|---|---|---|
| 1 | Basic completion | Returns `text`, populates `usage` (`estimated: true` if local), sets `stop_reason: "end"` |
| 2 | System prompt honored | Maps `req.system` natively (or prepends to first user turn when `system_prompt: "emulated"`) |
| 3 | Max tokens respected | Maps `max_tokens` and reports `stop_reason: "max_tokens"` when truncated |
| 4 | JSON output | Works cleanly with the strategy ladder (`native_schema`, `tool_forced`, `json_mode`, or `prompt_only`) |
| 5 | Tool call round-trip | Converts `ToolDef[]` to provider format and maps returned calls back to `tool_calls` (if `tool_calling: true`) |
| 6 | Long input | Maps oversized prompts to `context_exceeded` |
| 7 | Error mapping | Maps 401/403 → `auth_error`, 404 → `model_not_found`, 429 → `rate_limit`, 5xx → `server_error`, timeout → `timeout` |
| 8 | Abort handling | Cancelling `ctx.abort` aborts the in-flight request promptly |
| 9 | Key hygiene | Error messages, thrown errors, and `raw` outputs contain no API key or auth header material |
| 10 | Concurrency | Parallel calls complete independently without cross-talk |

### Adding an MCP Tool, Resource, or Prompt

1. Implement or update the underlying method on `SwarmCoordinator` (`src/swarm/coordinator.ts`).
2. Register it in `createBuildingBlocksServer` (`src/server.ts`) using `server.registerTool`, `server.registerResource`, or `server.registerPrompt` with strict `zod` schemas and clear descriptions.
3. Return structured JSON via `jsonText(...)` and handle errors via `errorResult(...)` (`isError: true`).
4. Update assertions in `tests/coordinator-and-mcp.test.ts`, plus the reference tables in `README.md` and `SKILL.md`.

### Modifying Routing, Budgets, or Prompt Layers

- **Routing precedence** is fixed to: `task override > specialist role > team (lead/specialist) > assisted assignment > profile model_hint (static) > tier default > global default`. Do not weaken this without a documented breaking-change issue.
- **Specialist prompts** in `src/prompts/assembler.ts` are intentionally short and rigid so smaller/local models can succeed in one pass. Avoid dumping the entire blackboard into specialist prompts; slice only relevant contracts and inputs.

---

## Testing Guidelines

- **No live network calls**: Tests must run completely offline using `MockAdapter` (`src/adapters/mock.ts`) and `InMemoryTransport` (`@modelcontextprotocol/sdk/inMemory.js`).
- **Keep tests deterministic**: Avoid flaky timers and assert exact error codes, statuses, and precedence outcomes.
- **Verify the compiled stdio binary** after touching `src/index.ts` or `src/server.ts`:

```bash
npm run build
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke","version":"1.0"}}}' | node dist/index.js
```

---

## Git Workflow & Commit Conventions

1. Fork the repository and branch from `main` using a descriptive prefix:
   - `feat/<short-name>`
   - `fix/<short-name>`
   - `docs/<short-name>`
   - `refactor/<short-name>`
   - `test/<short-name>`
   - `chore/<short-name>`
2. Write concise **Conventional Commits** messages:
   - `feat(adapters): add bedrock provider adapter`
   - `fix(routing): preserve host_model_fallback when deduping chain`
   - `docs(readme): document ollama capability overrides`
   - `test(pipeline): verify 95% budget freeze on optional tasks`
3. Keep each commit/PR focused on a single logical change. Avoid mixing unrelated refactors with bug fixes.

---

## Pull Request Checklist

Before requesting review, confirm:

- [ ] `npm run typecheck` passes with zero errors.
- [ ] `npm run build` succeeds cleanly.
- [ ] `npm test` passes with zero failures, and new behavior is covered by tests.
- [ ] No raw API keys, tokens, `.env` files, `node_modules/`, or `dist/` artifacts are committed.
- [ ] All relative imports end in `.js`.
- [ ] Documentation (`README.md`, `SKILL.md`, `AGENTS.md`) is updated if tools, profiles, adapters, or config fields changed.
- [ ] PR description explains **what** changed, **why**, and **how** it was verified.

---

## Review Process

- Maintainers review PRs for correctness, adherence to invariants (especially secret hygiene, provider isolation, and mechanical enforcement), minimal complexity, and test coverage.
- Feedback will be given as concrete, actionable items. Please address or discuss each item and push follow-up commits to your branch.
- Once approved and verified, the PR will be merged into `main`.

---

## License

By contributing to `Building-Blocks-MCP`, you agree that your contributions will be licensed under the **GNU General Public License v3.0 (`GPL-3.0-only`)**. See [LICENSE](LICENSE) for the full text.
