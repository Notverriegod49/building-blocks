# Contributing to `building-blocks`

Thank you for your interest in contributing to `building-blocks`! This document covers local setup, coding conventions, how to extend the server (profiles, adapters, tools), and how to submit changes.

## Development Setup

### Prerequisites

- Node.js `>= 20.0.0`
- npm

### Commands

```bash
git clone https://github.com/Notverriegod49/building-blocks.git
cd building-blocks
npm install

npm run typecheck   # Type-check with tsc --noEmit
npm run build       # Compile src/ -> dist/
npm test            # Run all unit & E2E tests via tsx --test
```

## Coding Conventions

- **TypeScript strict mode** (`"strict": true`, ESM with `"module": "NodeNext"`).
- **Relative imports must include `.js` extensions** (e.g., `import { foo } from "./bar.js";`) so compiled ESM runs natively in Node.js.
- **Keep dependencies minimal**. Provider adapters use Node's built-in `fetch` and `AbortController` rather than heavy vendor SDKs.
- **Zero secret leakage**:
  - Never accept raw API keys in configs, prompts, or tool arguments—always accept an environment variable name (`api_key_env`) and validate it with `validateApiKeyEnvName`.
  - Pass error strings, logs, and blackboard text through `redactSecrets` whenever provider output or external input could contain credentials.
- **Preserve provider-agnostic layers**: Provider-specific request/response translation belongs strictly inside `src/adapters/`. Never branch on provider names in prompts, profiles, or the coordinator.
- **Mechanical enforcement over prompt-only rules**: Budgets, messaging channels, contract validation, assisted-mode pools, and JSON schema validation must be enforced in server code, not only described in prompts.

## Common Extension Tasks

### Adding a Built-In Role Profile

1. Add the `RoleProfile` entry to `BUILTIN_PROFILES` in `src/profiles/builtins.ts`.
2. Include realistic `team_templates`, `cross_cutting_teams`, `produces`/`consumes` handoffs, `integration_order`, `acceptance_gates`, `keywords`, and `min_staffing` floors for `S`, `M`, `L`, and `XL`.
3. Use capability tags in `model_hint` (e.g., `code`, `long_context`, `vision`, `reasoning`, `general`, `cheap`)—never hard-code provider or model names.
4. Update the profile count assertion in `tests/coordinator-and-mcp.test.ts` and the profile table in `README.md`.

### Adding a Provider Adapter

1. Create `src/adapters/<provider>.ts` implementing `ProviderAdapter` from `src/types.ts`:
   - `id`: unique provider string.
   - `validate(entry)`: check required fields and `api_key_env` presence without leaking keys.
   - `capabilities(entry)`: start from conservative defaults and merge `entry.capabilities` via `mergeCapabilities`.
   - `complete(req, entry, ctx)`: honor `ctx.timeout_ms` and `ctx.abort`, always populate `usage` (marking `estimated: true` if locally estimated), and normalize errors via `mapError`.
   - `mapError(err)`: map provider errors into the normalized `ErrorCode` taxonomy with secrets redacted.
2. Register the adapter in `createDefaultAdapterRegistry` (`src/adapters/index.ts`).
3. Add conformance tests in `tests/pipeline.test.ts` covering basic completion, error mapping, abort, key hygiene, and structured output / tool calling if supported.

### Adding or Changing an MCP Tool

1. Implement the domain logic in `src/swarm/coordinator.ts` (keep `src/server.ts` as a thin transport/schema adapter).
2. Register the tool in `src/server.ts` with a `zod` `inputSchema` and clear description.
3. Add end-to-end coverage in `tests/coordinator-and-mcp.test.ts` using `InMemoryTransport` and update `README.md`.

## Submitting a Pull Request

1. Fork the repository and create a focused branch (`feat/...`, `fix/...`, `docs/...`).
2. Keep changes scoped to one concern and avoid unrelated formatting diffs.
3. Ensure `npm run typecheck`, `npm run build`, and `npm test` all pass.
4. Open a pull request explaining **what** changed, **why**, and **how** you verified it.

## License

By contributing to `building-blocks`, you agree that your contributions will be licensed under the [Apache License, Version 2.0](LICENSE).
