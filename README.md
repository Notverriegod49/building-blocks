<p align="center">
  <img src="assets/icon.png" alt="Building blocks" width="240" />
</p>

<h1 align="center">Building blocks</h1>

A role-adaptive **Model Context Protocol (MCP)** server that turns a single request into a coordinated, multi-layered swarm of **Orchestrator → Team Leads → Specialists**.

[Try the 51-agent demo](#swarm-viewer) or [set up the MCP server](#quickstart).

Instead of using a fixed org chart or a single model for every job, Building blocks (`building-blocks`) classifies each brief into a domain role profile (or synthesizes one for unknown domains), adapts the team topology to fit complexity, coordinates parallel work through written interface contracts and a shared blackboard, and routes each agent to the right model across providers.

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6.svg)](https://www.typescriptlang.org/)

---

## Table of Contents

- [Features](#features)
- [Swarm viewer](#swarm-viewer)
- [Quickstart](#quickstart)
  - [Install with an AI Agent](#install-with-an-ai-agent)
- [Installation](#installation)
- [MCP Setup](#mcp-setup)
- [Usage](#usage)
  - [Workflow Lifecycle](#workflow-lifecycle)
  - [Tools (15)](#tools-15)
  - [Resources (12)](#resources-12)
  - [Prompt Primitives (3)](#prompt-primitives-3)
  - [Static vs. Assisted Model Selection](#static-vs-assisted-model-selection)
  - [Privacy-Sensitive Runs](#privacy-sensitive-runs)
  - [Worked Example: Medieval Knight](#worked-example-medieval-knight)
- [Components](#components)
- [Technical Detail](#technical-detail)
  - [Architecture](#architecture)
  - [Model Resolution Precedence](#model-resolution-precedence)
  - [Layered Role Prompts (L0–L7)](#layered-role-prompts-l0l7)
  - [Call Pipeline & Structured Output Ladder](#call-pipeline--structured-output-ladder)
  - [Built-In Provider Adapters](#built-in-provider-adapters)
  - [Coordination & Mechanical Guardrails](#coordination--mechanical-guardrails)
  - [Validation Checklist & Error Taxonomy](#validation-checklist--error-taxonomy)
  - [Security & Secret Hygiene](#security--secret-hygiene)
- [Limitations](#limitations)
- [Troubleshooting](#troubleshooting)
- [Contributing](#contributing)
- [License](#license)

---

## Features

- **3-Tier Hierarchical Swarm**: Orchestrator and Team Leads default to the client's `host` model (via MCP sampling) for planning, judging, and integration; Specialists run on any model(s) you configure for fast, narrow execution.
- **[Interactive swarm viewer](#swarm-viewer)** — See current assignments across teams, inspect model routing, and trace messages and reviews between agents.
- **7 Built-In Role Profiles + Unknown-Domain Meta-Prompt**: Ready-to-use org charts with complexity-scaled staffing (`S` / `M` / `L` / `XL`) for `3d_character`, `software_project`, `research_report`, `creative_writing`, `data_analysis`, `marketing_campaign`, and `game_design`. Unknown domains receive a meta-prompt to synthesize and register a custom real-world departmental profile.
- **Adaptive Team Formation**: Automatically scales specialist counts, toggles optional teams (e.g., `rigging`, `frontend`, `modeling`, `narrative`), and adapts structure to brief signals (such as splitting clothing into `armor_plates` and `undergarments_cloth` for armored characters).
- **Named Model Registry & Multi-Provider Routing**: Define models once by alias and bind them by tier, team, role, or single-task override. Includes built-in adapters for `inherit` (MCP sampling), `anthropic`, `openai`, `google`, and `openai_compatible` (Ollama, vLLM, LM Studio, and gateways).
- **Assisted Mode with Guardrails**: Let the orchestrator choose `lead_model` and specialist `model` aliases inside `SwarmPlan` while the server enforces approved `model_pool` membership and projected `cost_ceiling`.
- **Resilient Call Pipeline**: Per-provider and per-model concurrency caps, retry with backoff, automatic fallback chains (with cycle detection and `degraded_review` flagging), 4-rank structured output strategy ladder, Ajv JSON Schema validation, 1x automatic repair re-prompt on malformed JSON, server-side tool loop, and `actions` array fallback for non-tool-calling models.
- **Contracts, Blackboard & Review Gates**: Shared blackboard, versioned interface contracts with `propose` / `approve` / `reject` updates, bounded review rounds with automatic dependency unblocking, and mechanically enforced messaging channels.
- **Budget Tracking & Secret Hygiene**: Per-alias, per-team, and per-tier token/cost tracking with an 80% warning and 95% optional-work freeze. Credentials are referenced strictly by environment variable name and redacted from logs, errors, and blackboard messages.

---

## Swarm viewer

[Download the standalone viewer](https://github.com/Notverriegod49/building-blocks/raw/refs/heads/main/viewer/index.html) or open `viewer/index.html` from a local checkout in Chrome or Edge. The demo runs locally without a build, MCP server, or API keys.

The **Kira XL demo** simulates one orchestrator, 10 team leads, and 40 specialists building a game character. A simulated task changes status every six seconds.

![Kira XL demo showing the project brief, specialist assignments, review counts, and messages between agents](assets/swarm-viewer.png)

- **Work** shows each team's goal and each specialist's current or last recorded assignment. Select a team heading to focus its nodes in the graph.
- **Graph** shows the reporting hierarchy, model assignments, and task status. Drag nodes to rearrange them or scroll to zoom.
- **Activity** lets you search messages, tasks, reviews, and model calls. Select a message to trace its route. Pausing the viewer leaves the swarm running.

### Follow your own run

1. Add `"checkpoint_path": "run.json"` to your `swarm_init` arguments.
2. In the viewer, select **Open run** and choose `.building-blocks-checkpoints/run.json` in the MCP server's working directory. If you set `BUILDING_BLOCKS_CHECKPOINT_DIR`, look there instead.
3. **Following** checks the file every 1.5 seconds. Changes appear when the coordinator writes a checkpoint. In **Snapshot** mode, reopen the file to refresh it.

Checkpoints can contain project data. Keep them private. See the [viewer guide](viewer/README.md) for navigation, build, and test instructions.

---

## Quickstart

### Install with an AI Agent

Paste this prompt into any MCP-capable coding agent (Claude Code, Cursor, Codex, Antigravity, T3 Code, Windsurf, etc.):

```text
Clone and install https://github.com/Notverriegod49/building-blocks into a permanent local directory (not /tmp or a scratch folder):
1. Verify Node.js >= 20 is installed; if not, stop and ask me to install it.
2. Run `npm install`, `npm run build`, and `npm test` to confirm everything compiles and passes.
3. Register `dist/index.js` as a stdio MCP server named `building-blocks` (command: `node`, args: `["<abs-path>/dist/index.js"]`) using my client's standard MCP setup.
4. Optionally copy `SKILL.md` into my active skills directory as `building-blocks/SKILL.md`.
5. Ask me which model provider(s) I want for specialists and reference API keys strictly by environment variable name (`api_key_env`)—never store raw keys in files or prompts.
6. Verify the server responds to an MCP `initialize` handshake and summarize the installed path and config.
```

### 1. Clone, install, and build (Manual)

```bash
git clone https://github.com/Notverriegod49/building-blocks.git
cd building-blocks
npm install
npm run build
npm test
```

### 2. Set your provider API key(s)

Only the provider(s) you bind need environment variables. Local `openai_compatible` endpoints (e.g., Ollama) can leave `api_key_env` unset.

```bash
# Linux / macOS
export ANTHROPIC_API_KEY="sk-ant-..."
export OPENAI_API_KEY="sk-..."
export GOOGLE_API_KEY="AIza..."
```

```powershell
# Windows PowerShell
$env:ANTHROPIC_API_KEY = "sk-ant-..."
$env:OPENAI_API_KEY = "sk-..."
$env:GOOGLE_API_KEY = "AIza..."
```

### 3. Register the MCP server and start a swarm

Once connected to your MCP client (see [MCP Setup](#mcp-setup)), run the guided `swarm_start` prompt or call `swarm_init` directly:

```json
{
  "request": "Create an advanced 3D model of a medieval knight, battle-worn, game-ready",
  "specialist_model": {
    "provider": "anthropic",
    "model": "claude-haiku-4-5",
    "api_key_env": "ANTHROPIC_API_KEY"
  },
  "complexity": "auto"
}
```

Then step through the lifecycle:

1. Review the returned `suggested_plan` (and `data_disclosure`), tailor if desired, and call `swarm_plan`.
2. Call `swarm_spawn_team` (omit `team_id` to spawn all planned teams).
3. Call `swarm_dispatch` to run specialist tasks against their narrow prompts and contracts.
4. Call `swarm_review` (`accept`, `revise`, or `reject`) on each deliverable.
5. Call `swarm_merge` to assemble `swarm://{id}/final`.

---

## Installation

### Prerequisites

- **Node.js `>= 20.0.0`** (uses built-in `fetch`, `AbortController`, and `node:test`)
- **npm** (included with Node.js)

### Build from source

```bash
git clone https://github.com/Notverriegod49/building-blocks.git
cd building-blocks
npm install
npm run build
```

This compiles TypeScript from `src/` into `dist/` (entrypoint `dist/index.js`).

### Optional: link globally on `PATH`

```bash
npm link
building-blocks
```

### Optional: preload a model & profile config file

Pass `--config <path>` or set `BUILDING_BLOCKS_CONFIG` to a JSON file containing reusable model aliases and/or custom profiles (**never** raw API keys):

```json
{
  "models": {
    "fast": {
      "provider": "anthropic",
      "model": "claude-haiku-4-5",
      "api_key_env": "ANTHROPIC_API_KEY",
      "tags": ["general", "cheap"],
      "cost_tier": 1,
      "in_pool": true
    },
    "gpt_coder": {
      "provider": "openai",
      "model": "gpt-4.1-mini",
      "api_key_env": "OPENAI_API_KEY",
      "tags": ["code"],
      "cost_tier": 2,
      "in_pool": true
    },
    "local_llama": {
      "provider": "openai_compatible",
      "base_url": "http://localhost:11434/v1",
      "model": "llama3.1:8b",
      "api_key_env": null,
      "tags": ["private", "cheap"],
      "cost_tier": 0,
      "limits": { "max_concurrent": 2 },
      "in_pool": true
    }
  }
}
```

```bash
node dist/index.js --config ./swarm.config.json
```

---

## MCP Setup

`building-blocks` communicates over **stdio** using `@modelcontextprotocol/sdk`.

### Generic `mcpServers` config (Claude Desktop, Cursor, Windsurf, etc.)

```json
{
  "mcpServers": {
    "building-blocks": {
      "command": "node",
      "args": [
        "/absolute/path/to/building-blocks/dist/index.js",
        "--config",
        "/absolute/path/to/swarm.config.json"
      ],
      "env": {
        "ANTHROPIC_API_KEY": "${ANTHROPIC_API_KEY}",
        "OPENAI_API_KEY": "${OPENAI_API_KEY}",
        "GOOGLE_API_KEY": "${GOOGLE_API_KEY}"
      }
    }
  }
}
```

> **Windows paths**: Use forward slashes or escaped backslashes (e.g. `C:/path/to/building-blocks/dist/index.js`).

### Claude Code CLI

```bash
claude mcp add building-blocks -- node /absolute/path/to/building-blocks/dist/index.js
```

### T3 Code

Register `building-blocks` through T3 Code's MCP server management (`t3_mcp_server_update` or the UI) with command `node` and arg `["C:/path/to/building-blocks/dist/index.js"]`.

> **Note on `host` (`inherit`) sampling**: If your MCP client does not advertise the `sampling` capability, `swarm_init` emits a warning. Either pass `host_model_fallback` (an alias in your registry) or bind `tiers.orchestrator` and `tiers.team_lead` to a registered provider alias—or let the host agent orchestrate by calling the tools directly while specialists execute via `swarm_dispatch`.

---

## Usage

### Workflow Lifecycle

```text
INIT → CLASSIFY → PLAN → CONTRACT → SPAWN → EXECUTE → REVIEW → INTEGRATE → FINAL_GATE → DELIVER
                                               ▲         │
                                               └─ REVISE ┘  (bounded by max_review_rounds)
```

### Tools (15)

| Tool | Primary Caller | Purpose |
|---|---|---|
| `swarm_init` | User / Client | Start a swarm. Accepts shorthand `specialist_model` or full `models` + `model_bindings`. Classifies request, runs 7-point validation, returns data disclosure, orchestrator prompt, and `suggested_plan` (or `meta_prompt`). |
| `swarm_plan` | Orchestrator | Validate and lock a `SwarmPlan` (teams, specialist counts, contracts, integration order, gates, style guide). Supports `strict_staffing: true`. |
| `swarm_spawn_team` | Orchestrator | Instantiate one `team_id` or all planned teams, previewing resolved model aliases and assembling Team Lead prompts. |
| `swarm_dispatch` | Team Lead | Assign a task to a specialist (`depends_on`, `model` override, `private`, `optional`, `requires_vision`, `output_schema`, `execute: true\|false`). |
| `swarm_status` | Any | Inspect phase, team counts, task statuses, open issues, token/cost budget snapshot, and fallbacks taken. |
| `swarm_review` | Lead / Orchestrator | Submit `accept`, `revise` (optional `auto_redispatch: true`), or `reject` with `feedback[]`. Unblocks dependent tasks on `accept`. |
| `swarm_message` | Any (within rules) | Send a message along an allowed channel; mechanically enforced and logged to the blackboard. |
| `swarm_contract_update` | Lead / Orchestrator | `propose`, `approve`, or `reject` a mid-run interface contract change; bumps contract version on approval. |
| `swarm_merge` | Orchestrator | Combine accepted deliverables in `integration_order`, evaluate gates, and publish `swarm://{id}/final`. |
| `swarm_list_profiles` | User / Client | List built-in and custom role profiles (`include_details: true` for full templates). |
| `swarm_register_profile` | User / Orchestrator | Add or update a custom `RoleProfile` (e.g., generated via the unknown-domain meta-prompt). |
| `swarm_list_models` | User / Orchestrator | List registered aliases, tags, cost tier, context window, capabilities, `api_key_configured` status, and usage. |
| `swarm_register_model` | User / Client | Add or update a named model alias at runtime (globally or scoped to a `swarm_id`). |
| `swarm_set_binding` | User / Client | Update a `tier`, `team`, or `role` binding mid-run (applies to tasks not yet dispatched). |
| `swarm_terminate` | User / Orchestrator | Stop a swarm and return partial integrated results (`status: "partial_terminated"`). |

### Resources (12)

| URI | Description |
|---|---|
| `swarm://profiles` | All built-in and custom role profiles |
| `swarm://examples/medieval_knight` | Full worked example `SwarmPlan` showing adaptive team tailoring |
| `swarm://{id}/plan` | Locked `SwarmPlan` |
| `swarm://{id}/blackboard` | Full shared blackboard state |
| `swarm://{id}/contracts` | All interface contracts |
| `swarm://{id}/style_guide` | Shared conventions (units, naming, tone, palette) |
| `swarm://{id}/decisions` | Orchestrator and router decision log |
| `swarm://{id}/issues` | Open and resolved blockers, warnings, and errors |
| `swarm://{id}/teams/{team}/state` | Team status, lead/specialist roster, and task IDs |
| `swarm://{id}/teams/{team}/deliverable` | Assembled `TeamDeliverable` |
| `swarm://{id}/final` | Integrated `FinalDeliverable` |
| `swarm://{id}/log` | Events, decisions, and sanitized call logs |

### Prompt Primitives (3)

- `swarm_start` — Guided intake asking for goal, specialist model(s), selection mode, and constraints before invoking `swarm_init`.
- `swarm_review_all` — Orchestrator's final gate checklist (including checking for `degraded_review` fallbacks).
- `swarm_postmortem` — Summarizes team adaptations, token/cost usage by tier, fallbacks, repairs, contract changes, and next-run recommendations.

### Static vs. Assisted Model Selection

**Static mode (default)** — Explicit bindings decide every agent's model. If a specialist role has no explicit binding, its profile's `model_hint` tag (e.g., `code`, `long_context`, `vision`, `reasoning`) picks the cheapest matching tagged model:

```json
{
  "request": "Build a REST API with a React dashboard",
  "models": {
    "fast": { "provider": "anthropic", "model": "claude-haiku-4-5", "api_key_env": "ANTHROPIC_API_KEY", "tags": ["general", "cheap"], "cost_tier": 1 },
    "gpt_coder": { "provider": "openai", "model": "gpt-4.1-mini", "api_key_env": "OPENAI_API_KEY", "tags": ["code"], "cost_tier": 2 },
    "gemini_long": { "provider": "google", "model": "gemini-2.5-flash", "api_key_env": "GOOGLE_API_KEY", "tags": ["long_context"], "cost_tier": 2 }
  },
  "model_bindings": {
    "tiers": { "orchestrator": "host", "team_lead": "host", "specialist": "fast" },
    "teams": {
      "backend": { "specialist": "gpt_coder" },
      "frontend": { "specialist": "gpt_coder" }
    },
    "roles": { "security_reviewer": "host" }
  },
  "fallbacks": { "gpt_coder": ["fast"], "gemini_long": ["fast"] }
}
```

**Assisted mode** — The orchestrator receives the approved `model_pool` catalog in its prompt and may set `lead_model` and `model` per specialist group in `SwarmPlan`. The server rejects any alias outside `model_pool` or exceeding projected `budgets.cost_ceiling`:

```json
{
  "model_selection": "assisted",
  "model_pool": ["fast", "gpt_coder", "gemini_long"],
  "budgets": { "token_budget_total": 500000, "cost_ceiling": 40 }
}
```

### Privacy-Sensitive Runs

Set `"privacy": { "default_private": true }` in `swarm_init` (or `task.private: true` on individual dispatches). Only models tagged `"private"` (such as a local Ollama/vLLM server) are eligible; tasks without an eligible private model fail instead of leaking to a cloud provider.

### Worked Example: Medieval Knight

Read `swarm://examples/medieval_knight` for the complete JSON plan. For *"Create an advanced 3D model of a medieval knight, battle-worn, game-ready"*, `building-blocks` adapts the `3d_character` profile (`L` complexity) by:

- Dropping optional **Rigging** (no animation requested).
- Splitting **Clothing** into **Armor Plates** (hard-surface, 4 specialists) and **Under-Garments & Cloth** (soft-goods/maille, 3 specialists).
- Reducing **Hair & Fur** to 1 specialist (helmeted knight).
- Adding **Weathering & Wear** to **Texturing** for battle-worn metal and leather.
- Defining contracts: `body_to_armor_plates` (cm, Y-up), `armor_to_texturing` (UV islands, 4k max), and `texturing_to_shading` (`knight_{part}_{map}`).

---

## Components

```text
building-blocks/
├── assets/
│   ├── icon.png                      # Minimalist monochrome repository icon (1024x1024)
│   └── icon.svg                      # Vector source for the repository icon
├── src/
│   ├── index.ts                      # Stdio CLI entrypoint & --config loader
│   ├── server.ts                     # McpServer wiring: 15 tools, 12 resources, 3 prompts
│   ├── types.ts                      # Shared domain, routing, adapter, and state types
│   ├── security.ts                   # Env-var validation, secret redaction, data disclosure
│   ├── adapters/
│   │   ├── base.ts                   # ProviderAdapter interface, AdapterRegistry, HTTP/error helpers
│   │   ├── inherit.ts                # Host MCP sampling adapter (sampling/createMessage)
│   │   ├── anthropic.ts              # Anthropic Messages API adapter
│   │   ├── openai.ts                 # OpenAI Chat Completions adapter (shared helper)
│   │   ├── google.ts                 # Google Gemini GenerateContent adapter + schema sanitizer
│   │   ├── openai-compatible.ts      # Ollama / vLLM / LM Studio / gateway adapter
│   │   ├── mock.ts                   # Deterministic mock adapter for testing/dry-runs
│   │   └── index.ts                  # Default AdapterRegistry factory
│   ├── profiles/
│   │   ├── builtins.ts               # 7 built-in role profiles & min_staffing floors
│   │   ├── registry.ts               # ProfileRegistry, classifier, adaptive plan generator
│   │   └── examples.ts               # Worked MEDIEVAL_KNIGHT_EXAMPLE plan
│   ├── prompts/
│   │   └── assembler.ts              # L0–L7 prompt builders, meta-prompt, envelope schema
│   ├── routing/
│   │   ├── router.ts                 # Config normalization, 7-point validator, precedence resolver
│   │   └── pipeline.ts               # BudgetTracker, ConcurrencyScheduler, CallPipeline
│   └── swarm/
│       └── coordinator.ts            # SwarmCoordinator lifecycle, blackboard, contracts, messaging
├── viewer/                           # Standalone swarm viewer, demos, source, and tests
├── tests/
│   ├── routing.test.ts               # Precedence, hints, privacy, cycles, assisted mode, redaction
│   ├── pipeline.test.ts              # Repair, strategy ladder, actions fallback, budgets, concurrency
│   └── coordinator-and-mcp.test.ts   # Full E2E in-memory MCP lifecycle & messaging enforcement
├── package.json
├── tsconfig.json
├── AGENTS.md                         # Repository guide for AI coding agents
├── CONTRIBUTING.md                   # Contribution guidelines
├── SKILL.md                          # Agent skill instructions for using building-blocks
└── LICENSE                           # GNU General Public License v3.0
```

### Built-In Profile Staffing Defaults

| Profile ID | Orchestrator Title | Default Teams | Min Staffing (`S` / `M` / `L` / `XL`) |
|---|---|---:|---|
| `3d_character` | Art Director / Overall Supervisor | 10 | 5/10 · 8/20 · 9/24 · 10/28 |
| `software_project` | Principal Engineer / Tech Lead | 7 | 4/8 · 6/15 · 7/20 · 7/24 |
| `research_report` | Editor-in-Chief / Research Director | 6 | 4/8 · 6/14 · 6/17 · 8/22 |
| `creative_writing` | Showrunner / Executive Editor | 5 | 4/9 · 5/14 · 5/17 · 5/20 |
| `data_analysis` | Head of Analytics | 5 | 4/8 · 5/13 · 5/14 · 5/18 |
| `marketing_campaign` | CMO / Creative Director | 5 | 4/8 · 5/14 · 5/15 · 5/18 |
| `game_design` | Game Director | 6 | 4/9 · 6/15 · 6/18 · 7/22 |

Default limits (`DEFAULT_LIMITS` in `src/routing/router.ts`): `max_teams: 12`, `max_specialists_per_team: 8`, `max_concurrent_specialists: 16`, `max_review_rounds: 3`, `token_budget_total: 500000`, `timeout_seconds_per_task: 120`, `max_tool_iterations: 12`.

---

## Technical Detail

### Architecture

```text
  Orchestrator / Team Lead / Specialist
                   │
                   ▼
          ┌─────────────────┐
          │   ModelRouter   │  precedence → fallback chain → capability & privacy filter
          └────────┬────────┘
                   ▼
          ┌─────────────────┐
          │  CallPipeline   │  budget check → concurrency semaphore → prompt adapter
          │                 │  → strategy ladder → adapter.complete → Ajv validate
          │                 │  → 1x repair → retry/fallback → safe log & events
          └────────┬────────┘
                   ▼
  [ inherit | anthropic | openai | google | openai_compatible | custom ]
```

### Model Resolution Precedence

Most specific binding wins:

```text
task override  >  specialist role  >  team (lead or specialist)  >  assisted assignment  >  profile model_hint (static)  >  tier default  >  global default
```

### Layered Role Prompts (L0–L7)

| Layer | Name | Orchestrator | Team Lead | Specialist |
|---|---|---:|---:|---:|
| `L0` | Identity | Full | Full | Full |
| `L1` | Domain Frame | Full | Full | — |
| `L2` | Mission | Full | Full | One-line |
| `L3` | Scope / Rules | Full | Full | Strict rules |
| `L4` | Contracts / Conventions | Style guide | Full team contracts | Relevant slice only |
| `L5` | Task | Responsibilities | Responsibilities | Concrete task + inputs |
| `L6` | Output Spec | SwarmPlan | TeamDeliverable | Strict JSON envelope |
| `L7` | Quality Bar | Gates | Review bar | Acceptance checklist |

### Call Pipeline & Structured Output Ladder

For JSON-formatted calls (such as specialist envelopes), `CallPipeline` picks the strongest strategy supported by the target model:

1. **`native_schema`** — Provider-enforced JSON schema (`openai`, `google`).
2. **`tool_forced`** — Registers an internal `__submit_structured_output` tool and forces the model to call it (`anthropic`, tool-capable models).
3. **`json_mode`** — Provider guarantees valid JSON syntax.
4. **`prompt_only`** — Appends strict JSON-only instructions (default for `openai_compatible` and `inherit`).

Every rank still strips markdown code fences, parses JSON, validates with **Ajv**, and re-prompts **once** on the same model with the exact error if validation fails before escalating down the fallback chain.

### Built-In Provider Adapters

| Adapter ID | Endpoint / Transport | Default `structured_output` | Default `tool_calling` | Auth Env Default |
|---|---|---|---:|---|
| `inherit` | MCP `sampling/createMessage` | `none` | `false` | n/a |
| `anthropic` | `POST /v1/messages` | `tool_forced` | `true` | `ANTHROPIC_API_KEY` |
| `openai` | `POST /chat/completions` | `native_schema` | `true` | `OPENAI_API_KEY` |
| `google` | `POST /models/{id}:generateContent` | `native_schema` | `true` | `GOOGLE_API_KEY` |
| `openai_compatible` | `POST {base_url}/chat/completions` | `none` (conservative) | `false` | optional (`null` allowed) |

Any capability flag can be overridden per model entry via `capabilities: { ... }`.

### Coordination & Mechanical Guardrails

- **Messaging (`swarm_message`)**:
  - Specialists may message **only** their own lead (`lead` or `{team_id}_lead`).
  - Team leads may message their specialists, the orchestrator, and **only** other team leads sharing an interface contract.
  - Every message is logged to `swarm://{id}/blackboard`.
- **Budget thresholds (`BudgetTracker`)**:
  - At **80%** of `token_budget_total` or `cost_ceiling`, a warning issue is recorded.
  - At **95%**, `optional: true` tasks are frozen (`status: "frozen_budget"`).
  - At **100%**, further calls fail with `budget_exceeded`.
- **Fallback provenance**: Every completed task stores `produced_by: { alias, provider, model_used, fallback_from, degraded_review, repaired }`. If a review or team-lead call falls back to a lower `cost_tier`, `degraded_review: true` is flagged.

### Validation Checklist & Error Taxonomy

At `swarm_init`, `ModelRouter.validateConfig` checks and reports **all** failures together:

1. Every referenced alias (bindings, fallbacks, pool, defaults) exists in the registry.
2. `model_bindings.tiers.specialist` is bound.
3. Referenced non-`inherit` aliases pass `adapter.validate()` (unless `skip_validation_pings: true`).
4. No fallback cycles (`A → B → A`).
5. At least one `"private"`-tagged model exists if `privacy.default_private` is `true`.
6. Combined explicit `max_concurrent` limits vs. `max_concurrent_specialists` (warning if lower).
7. `host` sampling availability vs. `host_model_fallback` (warning if client lacks sampling).

Normalized error codes: `rate_limit`, `timeout`, `server_error`, `auth_error`, `model_not_found`, `context_exceeded`, `content_filtered`, `invalid_request`, `output_malformed`, `capability_missing`, `budget_exceeded`, `unknown`.

### Security & Secret Hygiene

- `api_key_env` is validated as an identifier (e.g., `OPENAI_API_KEY`). Strings resembling raw keys (`sk-...`, `AIza...`, `gsk_...`, `xai-...`, or strings longer than 48 chars) are rejected.
- `redactSecrets` scrubs registered env-var values and common bearer/key patterns from HTTP error messages, call logs, raw text saved on tasks, and blackboard messages.
- `swarm_init` returns `data_disclosure` mapping each provider/endpoint to the exact tiers, teams, and roles that may send data to it.

---

## Limitations

- **In-memory state & manual resume**: Swarms live in server memory. Passing `checkpoint_path` writes the full JSON state to disk after each phase, but automatic resume/reload on server restart is not yet implemented.
- **No live streaming over MCP tools**: Calls use `complete()` and return finished responses; `stream()` is defined on `ProviderAdapter` as optional and not yet exposed by the pipeline.
- **Heuristic token counting**: Pre-call context checks and providers that omit `usage` use a local `ceil(chars / 4)` approximation (marked `usage.estimated = true`).
- **Config-only startup validation**: Built-in adapters' `validate()` checks required fields and presence of the configured environment variable rather than issuing a billable test request.
- **Zero-SDK REST adapters**: `anthropic`, `openai`, and `google` call standard HTTP endpoints directly via `fetch`. Provider-specific newer endpoints (e.g., OpenAI Responses API) or beta headers can be added by extending or registering a custom adapter.
- **Host sampling depends on the client**: If your MCP client does not support `sampling/createMessage`, the server cannot autonomously invoke the `host` model—it either uses `host_model_fallback` or relies on the client agent driving the orchestrator/lead tools directly.
- **No built-in code execution sandbox**: Specialist `tool_allowlist` currently wires `swarm_message` inside the pipeline; external domain tools (shell, filesystem, Blender, etc.) are executed by the host agent or a custom `toolExecutor` hook.

---

## Troubleshooting

| Symptom / Error | Cause | Fix |
|---|---|---|
| `swarm_init validation failed` | One or more of the 7 checklist checks failed (all are listed together). | Address each bullet—typically missing `tiers.specialist`, unknown alias, fallback loop, or unset API key env var. Use `skip_validation_pings: true` for offline planning. |
| `api_key_env must be an environment variable NAME` | A raw API key (like `sk-...`) was passed instead of the env var name. | Export the key in your shell/MCP client `env` block and pass `"api_key_env": "OPENAI_API_KEY"`. |
| `MCP client does not advertise sampling` | `host` (`inherit`) is bound, and the client lacks MCP sampling. | Set `host_model_fallback` to a registered alias, bind `tiers.orchestrator`/`tiers.team_lead` to a provider alias, or drive orchestrator/lead steps from the host agent directly. |
| `Messaging rule violation: specialist ... may ONLY message their own lead` | A specialist tried to message another specialist or another team. | Route through `to: "lead"`. For cross-team communication, have the team lead message a contract-paired lead or the orchestrator. |
| `not in the approved model_pool` / `exceeds cost_ceiling` | In `assisted` mode, `SwarmPlan` picked an unapproved alias or projected cost was too high. | Restrict `lead_model`/`model` to aliases in `model_pool`, assign cheaper models, or raise `budgets.cost_ceiling`. |
| `Output failed validation after repair attempt` (`output_malformed`) | A smaller/local model returned invalid JSON twice in a row. | Add a strict `prompt_adapters[alias].append_system`, attach a stronger model in `fallbacks`, or enable `capabilities.structured_output: "json_mode"` if your server supports it. |
| `Budget is at >=95%; optional work is frozen` | Token or cost usage hit the 95% guardrail. | Complete required (`optional: false`) deliverables only, or increase `budgets.token_budget_total` / `cost_ceiling` on the next run. |
| `No capable model available ... lacks "private" tag` | A `private: true` task (or `default_private: true`) had no `"private"`-tagged model in its chain. | Register a local model (e.g., Ollama via `openai_compatible`) with `"tags": ["private"]` and bind it or add it to `fallbacks`. |
| Local Ollama/vLLM fails tool calls | `openai_compatible` defaults to `tool_calling: false` and `structured_output: "none"`. | Explicitly set `capabilities: { tool_calling: true, structured_output: "json_mode" }` on the registry entry only after verifying your server and model support them. |

---

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. If you are an AI coding agent working on this repository, see [AGENTS.md](AGENTS.md) for codebase conventions and invariants.

---

## License

Licensed under the **GNU General Public License v3.0 (GPL-3.0-only)**. See [LICENSE](LICENSE) for the full text.
