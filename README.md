# `building-blocks` — Role-Adaptive Swarm MCP Server

A Model Context Protocol (MCP) server that turns a single request into a coordinated, multi-layered swarm of **Orchestrator → Team Leads → Specialists**, with multi-provider model routing, layered role prompts (L0–L7), written interface contracts, a shared blackboard, review gates, and assisted-mode budget/pool validation.

## Features

- **Tiered Model Routing**: Orchestrator and team leads default to `host` (`provider: "inherit"` via MCP sampling), while specialists run on any model(s) you configure.
- **Named Model Registry & Secret Hygiene**: Define models once by alias. Credentials are referenced **only** by `api_key_env` environment variable name—raw keys are rejected and redacted from all logs, errors, and blackboard entries.
- **Strict Resolution Precedence**: `task override > specialist role > team (lead/specialist) > tier default > global default` (with optional `model_hint` tag matching in `static` mode).
- **Static & Assisted Selection**: In `assisted` mode, the orchestrator assigns `lead_model` / `model` in `SwarmPlan` and the server validates membership in `model_pool` and projected `cost_ceiling`.
- **7 Built-In Role Profiles + Custom Meta-Prompt**:
  - `3d_character` (10 teams, including Concept, Head & Face, Torso & Arms, Legs & Feet, Clothing, Hair & Fur, Texturing, Shading & Lighting, optional Rigging, QA & Integration)
  - `software_project` (7 teams)
  - `research_report` (6 teams)
  - `creative_writing` (5 teams)
  - `data_analysis` (5 teams)
  - `marketing_campaign` (5 teams)
  - `game_design` (6 teams)
  - Unknown domains trigger the real-world departmental meta-prompt and can be registered via `swarm_register_profile`.
- **Built-In Provider Adapters**: `inherit` (MCP sampling), `anthropic`, `openai`, `google`, `openai_compatible` (Ollama/vLLM/LM Studio/gateways), plus an extensible `AdapterRegistry`.
- **Structured Output Strategy Ladder**: `native_schema` → `tool_forced` → `json_mode` → `prompt_only`, always followed by fence stripping, Ajv schema validation, and 1x same-model repair before escalating.
- **Coordination & Mechanical Guardrails**: Shared blackboard, versioned interface contracts (`swarm_contract_update`), enforced messaging channels (specialists → lead only; leads → specialists, orchestrator, and contract-paired leads only), bounded review rounds, per-provider/per-model concurrency scheduling, and 80% warning / 95% optional-work budget freeze.

## Build & Test

```bash
npm install
npm run build
npm test
```

## Running the Server

```bash
node dist/index.js
# Optional: preload named models and custom profiles from JSON (no raw API keys!)
node dist/index.js --config ./swarm.config.json
```

## MCP Interface

### Tools (15)
`swarm_init`, `swarm_plan`, `swarm_spawn_team`, `swarm_dispatch`, `swarm_status`, `swarm_review`, `swarm_message`, `swarm_contract_update`, `swarm_merge`, `swarm_list_profiles`, `swarm_register_profile`, `swarm_list_models`, `swarm_register_model`, `swarm_set_binding`, `swarm_terminate`.

### Resources
- `swarm://profiles` — All built-in and custom role profiles
- `swarm://examples/medieval_knight` — Worked example showing adaptive team tailoring
- `swarm://{id}/plan`, `swarm://{id}/blackboard`, `swarm://{id}/contracts`, `swarm://{id}/style_guide`, `swarm://{id}/decisions`, `swarm://{id}/issues`
- `swarm://{id}/teams/{team}/state`, `swarm://{id}/teams/{team}/deliverable`
- `swarm://{id}/final`, `swarm://{id}/log`

### Prompt Primitives
- `swarm_start` — Guided intake (goal, specialist model, constraints)
- `swarm_review_all` — Orchestrator's final gate checklist
- `swarm_postmortem` — Run summary, fallbacks, and token/cost usage by tier
