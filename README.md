<p align="center">
  <img src="assets/icon.png" alt="Building blocks" width="240" />
</p>

<h1 align="center">Building blocks</h1>

An **MCP server for running large agent swarms efficiently**. Agents share only the context each one needs, and their work is reviewed before it's delivered.

One request becomes a coordinated swarm of **Orchestrator → Team Leads → Specialists**. The goal is hundreds of coding agents that keep each other informed as they work and deliver code that is ready for a pull request. The [roadmap](ROADMAP.md#direction) shows what works today and what is still to come.

[Try the 51-agent demo](#swarm-viewer) or [set up the MCP server](#quickstart).

Instead of using a fixed org chart or a single model for every job, Building blocks (`building-blocks`) classifies each brief into a domain role profile (or synthesizes one for unknown domains), adapts the team topology to fit complexity, coordinates parallel work through written interface contracts and a shared blackboard, and routes each agent to the right model across providers.

Two execution modes share the same routing, budget, and gate machinery:

- **Host-driven (manual)** — your MCP client agent makes the planning, delegation, review, and integration decisions by calling the lifecycle tools; the server executes specialist tasks and enforces the rules.
- **Autonomous** — `swarm_run_autonomous` takes one request and runs the whole mission inside the server: the orchestrator plans via a real model call, team leads decompose/dispatch/review via real model calls, and the orchestrator integrates against strict acceptance gates. Human-required gates pause the run for your decision.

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
  - [Autonomous Runs](#autonomous-runs)
  - [Tools (23)](#tools-23)
  - [Resources (13)](#resources-13)
  - [Prompt Primitives (3)](#prompt-primitives-3)
  - [Static vs. Assisted Model Selection](#static-vs-assisted-model-selection)
  - [Privacy-Sensitive Runs](#privacy-sensitive-runs)
  - [Worked Example: Medieval Knight](#worked-example-medieval-knight)
- [Components](#components)
- [Technical Detail](#technical-detail)
  - [Architecture](#architecture)
  - [Autonomous Runtime](#autonomous-runtime)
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

- **3-Tier Hierarchical Swarm**: Orchestrator and Team Leads default to the client's `host` model (via MCP sampling) for planning, judging, and integration; Specialists run on any model(s) you configure for fast, narrow execution. In autonomous mode the orchestrator and lead tiers reason through real model calls inside the server (bind them to provider aliases, or use a sampling-capable client).
- **One-Request Autonomous Runs**: `swarm_run_autonomous` plans, staffs, dispatches, reviews, and integrates a whole mission with bounded reasoning rounds, a shared cross-tier model-call cap, strict delivery gates, and pause-and-continue at `requires_human` gates. `swarm_run_queued` drains ready tasks; `swarm_resume` recovers a run from a checkpoint, and tasks interrupted by a restart are only re-run with your explicit `retry_interrupted` consent.
- **Real Execution Scheduler**: `swarm_dispatch` executes tasks through a scheduler with per-agent serialization (one in-flight call per agent identity), a global specialist concurrency cap, and budget admission. Accepted work automatically unblocks *and executes* dependent tasks, injecting versioned upstream artifacts and scoped mailbox messages into downstream prompts.
- **Enforced Delivery Gates**: Only executed, reviewed, accepted deliverables merge. `swarm_merge` refuses empty swarms, incomplete required teams, and failed gates; `requires_human` gates need an explicit passing sign-off. Autonomous runs pause (`awaiting_human`) instead of delivering past a pending human gate.
- **Optional Workspaces & Executable Gates**: Specialists can edit and test files in a directory you choose, and the server can run your tests itself before it accepts a delivery. Off by default. Read the risks in the [execution guide](docs/execution.md) first.
- **[Interactive swarm viewer](#swarm-viewer)** — See current assignments across teams, inspect model routing, and trace messages and reviews between agents.
- **8 Built-In Role Profiles + Unknown-Domain Meta-Prompt**: Ready-to-use staffing that scales with the work (`S` / `M` / `L` / `XL`) for `code_change`, `3d_character`, `software_project`, `research_report`, `creative_writing`, `data_analysis`, `marketing_campaign`, and `game_design`. Unknown domains receive a meta-prompt to synthesize and register a custom real-world departmental profile.
- **Adaptive Team Formation**: Automatically scales specialist counts, toggles optional teams (e.g., `rigging`, `presentation_export`, `frontend`, `modeling`, `narrative`) using word-boundary brief signals, and adapts structure to the brief (such as splitting clothing into `armor_plates` and `undergarments_cloth` for armored characters).
- **Named Model Registry & Multi-Provider Routing**: Define models once by alias and bind them by tier, team, role, or single-task override. Includes built-in adapters for `inherit` (MCP sampling), `claude_code` (your installed Claude Code, no API key), `anthropic`, `openai`, `google`, and `openai_compatible` (Ollama, vLLM, LM Studio, and gateways).
- **Assisted Mode with Guardrails**: Let the orchestrator choose `lead_model` and specialist `model` aliases inside `SwarmPlan` while the server enforces approved `model_pool` membership and projected `cost_ceiling`.
- **Resilient Call Pipeline**: Per-agent, per-provider, and per-model concurrency caps, retry with backoff, automatic fallback chains (with cycle detection and `degraded_review` flagging), 4-rank structured output strategy ladder, Ajv JSON Schema validation, 1x automatic repair re-prompt on malformed JSON, server-side tool loop, and `actions` array fallback for non-tool-calling models.
- **Contracts, Blackboard & Review Gates**: Shared blackboard, versioned interface contracts with `propose` / `approve` / `reject` updates, bounded review rounds, automatic dependency unblocking and downstream execution, a versioned artifact registry, scoped agent mailboxes, and mechanically enforced messaging channels.
- **Atomic Budget Accounting**: Estimated tokens/cost are reserved *before* every provider round-trip (including retries, repairs, and tool iterations), the wire `max_tokens` is clamped to the reserved headroom, and actual usage is reconciled afterwards, so parallel work cannot oversubscribe the budget. Transient contention waits briefly for pending settlements instead of failing fast (bounded, FIFO-fair, abortable; optional work still fails fast). Per-alias, per-team, and per-tier tracking with an 80% warning and 95% optional-work freeze. An opt-in **conservative mode** (`budgets.conservative: true` + `budgets.worst_case_output_tokens`) never shrinks reservations: each call is admitted only if its full declared worst case fits, so providers that stay within that worst case can never push settled totals past the limits. Credentials are referenced strictly by environment variable name and redacted from logs, errors, checkpoints, and blackboard messages.
- **Durable Checkpoints & Resume**: Atomic, secret-redacted JSON checkpoints (with budget snapshots) after each phase and before provider calls. `swarm_resume` validates and restores a run without re-executing accepted work; tasks interrupted mid-call are marked failed-interrupted and re-run only with explicit `retry_interrupted` consent, under the same task ID and a bounded attempt count.

---

## Swarm viewer

[Download the standalone viewer](https://github.com/Notverriegod49/building-blocks/raw/refs/heads/main/viewer/index.html) or open `viewer/index.html` from a local checkout in Chrome or Edge. The demo runs locally without a build, MCP server, or API keys.

The **Kira XL demo** simulates one orchestrator, 10 team leads, and 40 specialists building a game character. A simulated task changes status every six seconds. The run menu also offers a smaller **Kira · Character design** demo. Demos are labeled simulated and record no tier calls.

![Kira XL demo showing the project brief, specialist assignments, review counts, and messages between agents](assets/swarm-viewer.png)

- The **strip at the top** shows each stage (plan, build, task reviews, combined review, final checks, delivery) and who is working right now, on what and with which model.
- **Work** shows each team's goal and each specialist's current or last recorded assignment. Select a team heading to focus its nodes in the graph.
- **Graph** shows the reporting hierarchy, model assignments, and task status. The last column shows the reviews and checks that belong to no team: what each reviewer is reading, and what it found. Drag nodes to rearrange them or scroll to zoom.
- **Run** is an observability dashboard backed only by recorded checkpoint fields: lifecycle-state census, model calls by tier (from `call_logs`), the persisted budget snapshot, message delivery evidence (recipient consumption receipts), reviews and artifact versions, gate results, and integrity flags for states the runtime is designed to prevent (e.g., delivery despite failed gates). A configured tier model is shown as configuration only — it does not imply the tier ran.
- **Activity** is the event timeline with filter chips (Messages, Tasks, Reviews, Calls, Gates, System) and search. A `model_call_started` event with no matching call log shows as **in flight — no completion recorded**. Select a message to trace its route. Pausing the viewer leaves the swarm running.

### Watch a swarm live

When a swarm starts, the stdio MCP server opens this viewer in your browser and shows the agents as they work. Nothing to set up. Tool results include the link as `viewer_url`, so you can reopen the page or ask your agent for it.

Each working agent shows its current step, such as the file it edits, the command it runs, or the agent it waits for. **Timeline** shows every model call and tool call as it happens, so you can see which agents work at the same time and which sit idle. In the **Graph**, dots travel between agents as they send messages, hand out tasks and return results.

The page follows the newest swarm. Pick another one from the run menu. Later swarms use the page that is already open. When the MCP server stops, the page says **Disconnected** and keeps the last state it received.

**Inside the chat.** Chat clients that support [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) show a live panel in the conversation when a tool starts a swarm. It lists the stages, the work going on now, the teams, the reviewers and the latest messages, and it links to the full viewer. The browser page then stays closed. If no panel asks for the swarm within six seconds, the browser page opens. A client can show the panel only once the tool returns, so autonomous runs need `background: true` to be watched from the start.

**In the chat app's own browser.** The server can't open a browser inside your chat app, but your agent can if it has a tool for that. The server's instructions ask it to.

**Swarms started somewhere else.** A swarm that runs from a script or in another server isn't in this one. Ask your agent to call `swarm_watch` with the absolute path of its checkpoint file. It then appears in the same viewer and chat panel, and shows **Not running** if its process ends early. The file holds finished steps only, so agents show their last step instead of the current one.

Set `BUILDING_BLOCKS_VIEWER` in the MCP server's environment to change this:

| Value | Behavior |
| --- | --- |
| `open` (default) | Open the page when a swarm starts. In CI, over SSH, or on Linux without a display, only return the link. |
| `link` | Return the link without opening a browser. Chat panels still work. |
| `off` | No page, link or chat panel. |

The page is read-only and is served only on `127.0.0.1`, at an address with a random token. Anyone on this computer who has the link can read the swarm, so treat it like a password. While the browser starts, other accounts on the same computer may be able to see the link in the process list. On a shared computer, use `link` or `off`. Recognized secrets are redacted, and the fields that hold prompts, reference texts and deliverables are left out. The page and the panel do show what agents write: the request, objectives, messages and review feedback. They also show the file paths, search terms and command names of tool calls, but not what was read, written or printed. If an agent quotes a file there, the quote is visible. The panel gets its data through your chat client, but nothing is added to the conversation that the model reads. The HTTP gateway doesn't serve it.

### Follow a checkpoint file

Use this for a swarm on another computer, or to look at a finished run.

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
4. Optionally copy `SKILL.md` into my active skills directory as `building-blocks/SKILL.md`, and `skills/stop-before-merge` next to it. That skill makes you stop and ask me right before any merge.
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

### 2. Choose where the models come from

#### Use your Claude Code, without an API key

If [Claude Code](https://code.claude.com/docs) is installed and signed in on this computer, agents can run through it. Use `{ "provider": "claude_code", "model": "sonnet" }` as the model. `opus`, `haiku`, a full model name and `default` also work. An autonomous run then plans, works and reviews with it.

- **It counts against your Claude Code plan's limits.** Hundreds of agents can use them up quickly, so set a token budget. The server leaves API keys out of its environment, so a run can't be billed to one.
- **It only acts as the model.** It starts in an empty folder with none of its own tools, your settings, hooks or MCP servers. Agents use the swarm's [workspace tools](docs/execution.md), so permissions, evidence and reviews work as usual.
- **Tool loops reuse the prompt cache.** Each turn repeats the earlier prompt exactly.
- `params.thinking_level` sets the effort. Temperature, stop sequences and output token limits have no effect, so a budget can be exceeded by the calls already running, even in conservative mode.

Operators can change three things in the [server config](#start-swarms-with-only-a-request). All are optional.

```json
{ "local_agents": { "web_search": true, "max_processes": 6, "paths": { "claude_code": "/full/path/to/claude" } } }
```

`web_search` lets every agent search the web, for example for current documentation. Search terms leave your computer and results can contain misleading instructions, so it's off by default. `max_processes` limits how many calls run at once, and each takes about 330 MB of memory. On Windows the program must be `claude.exe`, because npm's `claude.cmd` can't be started directly. The provider isn't available over HTTP.

#### Use API keys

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

Then step through the lifecycle (host-driven mode):

1. Review the returned `suggested_plan` (and `data_disclosure`), then call `swarm_plan` with the `swarm_id` to use it. Add `teams` to [resize it](#how-big-should-a-swarm-be), or send a complete `plan`. In a complete plan, list every team exactly once in `integration_order`. Merge checks every planned team even when an older checkpoint omits one from the order. Use one specialist group per role per team with a positive integer count. Generated IDs (`team_role_index`) must be unique across teams, including when team or role names contain underscores. A manual plan can be revised until the first team spawns or autonomous execution starts. Start a new swarm to change a frozen plan.
2. Call `swarm_spawn_team` (omit `team_id` to spawn all planned teams).
3. Call `swarm_dispatch` to run specialist tasks against their narrow prompts and contracts. With `execute: true` (the default) the server executes the task and returns it in a settled state (`awaiting_review`, `blocked`, `failed`, or `frozen_budget`).
4. Call `swarm_review` (`accept`, `revise`, or `reject`) on each deliverable. Accepting automatically executes newly unblocked dependent tasks.
5. For code, call `swarm_review_change` so that [independent reviewers check the combined work](docs/execution.md#review-a-swarm-you-drive-yourself). They run on the swarm's models or as your own subagents, with any provider.
6. Call `swarm_merge` to assemble `swarm://{id}/final`. Merge is blocked until required teams are complete and every gate passes.

Or hand the whole mission to the autonomous runtime in one call (see [Autonomous Runs](#autonomous-runs)):

```json
{
  "result_mode": "summary",
  "request": "Create an advanced 3D model of a medieval knight, battle-worn, game-ready",
  "specialist_model": {
    "provider": "anthropic",
    "model": "claude-haiku-4-5",
    "api_key_env": "ANTHROPIC_API_KEY"
  },
  "complexity": "auto",
  "checkpoint_path": "knight.json"
}
```

With the shorthand, orchestrator and team leads default to `host` (MCP sampling). To run autonomous reasoning on provider models instead, pass a full `models` registry plus `model_bindings.tiers` binding `orchestrator` and `team_lead` to registered aliases (the shorthand is ignored when `model_bindings` is present).

`swarm_run_autonomous` returns a redacted run summary. With [verified approvals](docs/approvals.md), return the signed decision from the approver. Without configured keys, if a `requires_human` gate pauses the run (`status: "awaiting_human"`), continue it with `{ "swarm_id": "...", "human_gate_results": [{ "gate_id": "...", "passed": true }] }`.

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

#### Start swarms with only a request

Add `defaults` to the same file, and swarms that don't name their own models use these. Values in a call replace them one by one.

```json
{
  "models": { "main": { "provider": "anthropic", "model": "<model-id>", "api_key_env": "ANTHROPIC_API_KEY" } },
  "defaults": {
    "model_bindings": { "tiers": { "orchestrator": "main", "team_lead": "main", "specialist": "main" } },
    "budgets": { "token_budget_total": 300000, "cost_ceiling": 10 },
    "limits": { "max_concurrent_specialists": 8 }
  }
}
```

Then `swarm_run_autonomous` needs only `{ "request": "..." }`. Without defaults, a client that supports MCP sampling runs every tier on its own model. Many clients don't. There, `specialist_model` alone is enough for an autonomous run, because that model also plans and leads. If a client with sampling starts a run without naming models, every call stays on its own model, even when other models are registered.

#### Spend fewer tokens on tool definitions

A client may load every tool definition into the conversation. All 24 take about 8,600 tokens. If you only use autonomous runs, set `BUILDING_BLOCKS_TOOLS=autonomous` to list the 11 tools they need, about 3,900 tokens. It works over stdio and HTTP. This hides the other tools but isn't a permission setting.

#### Approve a custom provider

Each credential is bound to an origin (scheme, host and port). The built-in pairs are `OPENAI_API_KEY` with `https://api.openai.com`, `ANTHROPIC_API_KEY` with `https://api.anthropic.com` and `GOOGLE_API_KEY` with `https://generativelanguage.googleapis.com`.

Each provider in the operator config under `models` (or `swarm.models`) approves its origin and effective key name, including native defaults. To allow tools to supply custom models without preloading aliases, add a top-level `credentials` list to the same file and restart the server.

```json
{
  "credentials": [
    { "env": "MY_KEY", "origin": "https://llm.example.com" }
  ]
}
```

Set `MY_KEY` in the server environment. A tool can then use `"api_key_env": "MY_KEY"` with `"base_url": "https://llm.example.com/v1"`. Approval covers **all paths** on that origin. Keep this file outside writable workspaces. Tool arguments, skipped validation and checkpoints cannot grant access. Embedders can pass `credentials` and `initialModels` to `createBuildingBlocksServer`.

Keyed requests require HTTPS except for operator-approved loopback pairs. Keyless `openai_compatible` services on loopback work without setup. For keyless private services, preload a model with that origin. The built-in metadata blocklist still applies. Provider requests never follow redirects.

---

## MCP Setup

`building-blocks` uses **stdio** by default. For clients that need HTTP, see the [optional loopback gateway](docs/gateway.md). Launch it with `node dist/index.js --http`. It uses tenant tokens, isolated sessions and MCP client sampling. The token identifies a tenant, while individual sender names and gate decisions remain caller assertions.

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

Both modes traverse the same phases. In host-driven mode your agent drives each transition with the lifecycle tools; in autonomous mode the server's orchestrator/lead reasoning loops drive them, and `swarm_terminate` / early stop lands in `TERMINATED` with partial results.

### Autonomous Runs

`swarm_run_autonomous` executes a full mission in one tool call:

1. **Plan** — the orchestrator makes a real model call to approve the suggested plan, submit its own `SwarmPlan`, or abort. `staffing: { target_teams, target_specialists }` deterministically scales the suggested plan within limits.
2. **Execute** — each team lead independently decomposes its mandate into narrow specialist tasks (real model calls), dispatches them through the shared scheduler, reviews deliverables with bounded revision rounds, and consumes mailbox messages in follow-up rounds. A small job for a team of one goes straight to its specialist. Leads run in parallel; calls are serialized per agent identity.
3. **Integrate** — the orchestrator decides `deliver` / `rework` / `escalate_human` / `terminate` against delivery preconditions and gate evidence, with bounded rework rounds.

**Arguments.** Provide exactly one of `request` (new run) or `swarm_id` (continue a paused or resumed run). Name the models for a new run with `specialist_model` or `models` + `model_bindings`, unless the [operator set defaults or your client supports sampling](#start-swarms-with-only-a-request). New runs accept the same routing/budget/privacy options as `swarm_init`, plus:

| Option | Default | Meaning |
|---|---|---|
| `checkpoint` | `true` | Write an automatic `auto-*.json` checkpoint for a new run when `checkpoint_path` is omitted. |
| `result_mode` | `"full"` | Use `"summary"` to omit the inline final on foreground runs. |
| `background` | `false` | Return a job ID immediately and poll for progress. |
| `job_timeout_ms` | Server deadline | Positive integer for background runs only. Includes queue time and cannot extend the server deadline. |
| `strict_staffing` | `true` | Reject plans below the minimum staffing for the classified mission. Setting this to `false` makes the staffing floor advisory. |
| `strict_gates` | `true` | Refuse delivery unless every gate passes and required teams are complete; open `blocker`/`error` issues fail non-human gates. |
| `max_model_calls` | `400` | Shared cross-tier call cap (orchestrator + leads + specialists share one budget and call cap). Checked when each guarded operation is admitted; see [Autonomous Runtime](#autonomous-runtime) for the exact logical-execution vs provider-attempt semantics. |
| `max_integration_rounds` | `4` | Orchestrator integration/rework decision rounds. |
| `max_lead_rounds` | `4` | Follow-up reasoning rounds per team lead (mailbox/blocked-task handling). |
| `max_rework_rounds` | `2` | Orchestrator-initiated rework rounds. |
| `human_gate_results` | — | `[{ gate_id, passed, notes?, signed_decision? }]` decisions applied before continuing a paused run. Rework clears prior human approvals and retains rejections. Submit approvals only after the revised tasks pass review. The runtime rejects a batch containing an approval while rework remains outstanding. |
| `retry_interrupted` | `false` | Continue-run opt-in: re-execute tasks interrupted by a restart under their **original task IDs** (bounded at 3 provider executions per task). Without it, continuing a run that has interrupted tasks pauses safely with diagnostics. |

Autonomous planning validates the full `submit_plan` response before spawning. The plan must use the current swarm ID and classified complexity. If supplied, the profile ID must match the classification. The plan must keep each profile gate, its owner, phase, criteria and any human approval requirement. Extra gates and criteria are allowed.

Each new swarm saves its staffing floor and required gates at initialization. Autonomous continuation rechecks the stored plan before applying approvals or dispatching work. Older checkpoints without this snapshot use the registered profile for the original classification. If that profile is unavailable, register it before continuing.

For a local mock benchmark, run `npm run bench:efficiency` (46 tasks) or append `-- --large` to include 100 and 400 tasks. The benchmark estimates tokens as serialized characters divided by four, compares single reviews with batches of up to four and requests summary mode on each completed swarm. Use `npm run bench:efficiency -- --change` for the [scripted interface-change comparison](docs/communication.md#mock-measurements) at 46 and 400 tasks.

#### Tracking a long run

Use `result_mode: "summary"` on foreground `swarm_run_autonomous`, `swarm_merge` or `swarm_terminate` when you only need the outcome. The default `"full"` includes the delivery inline. Summary keeps status, gate results and usage. Read `final_uri` (`swarm://{id}/final`) in the same session when `has_final` is true. A partial delivery can exist after failure. With no final, `has_final` is false and `final_uri` is null. Resume and job status already omit deliveries.

Use `swarm_log { swarm_id, cursor: 0, limit: 50, event_type: "fallback_taken" }` for event payloads. Omit `event_type` for all events. Pass the absolute `next_cursor` with the same filter while `has_more` is true or to poll later. The limit defaults to 50 (1–100). Read `swarm://{id}/log` for the complete log including decisions, call logs and tool logs.

Foreground calls wait for the run to settle. Clients can include an MCP `_meta.progressToken` to receive phase and event-count notifications. For longer runs, add `"background": true` to a normal `swarm_run_autonomous` request, then use the returned `job_id` in the same session.

1. Call `swarm_job_status` with `{"job_id":"<id>","cursor":0,"limit":50}`. The page size defaults to 50 and accepts 1–100. Each event exposes only `event_id`, `type` and `timestamp`. Pass `next_cursor` on the next poll. Drain additional pages while `has_more` is true.
2. Read the job's `status` (`queued`, `running`, `cancelling`, `cancelled`, `timed_out`, `completed` or `failed`), `created_at` and optional `swarm_id`, `phase` and `finished_at`. A completed job can still require human input. Check **`result.status`** for delivery. When available, `result` also includes `phase`, `total_model_calls`, `calls_by_tier`, `tasks` and `topology`.
3. To stop work, call `swarm_job_cancel` with `{"job_id":"<id>"}`. Cancellation and deadlines block future guarded admissions. Already admitted calls can finish and incur usage. Check the terminal outcome before continuing.

The default session allows 4 concurrent background runs, 32 pending and 128 retained finished records. The default deadline is one hour including queue time. Only one autonomous run can own a given swarm at a time. Job records are ephemeral, but new runs write a checkpoint by default. After a restart, pass the reported `checkpoint_path` to `swarm_resume` and continue with the recovered swarm ID.

**When a run stops early.** Read `failure_reason` first. It explains any run that failed, terminated or hit a cap, and is `null` for a delivered or paused run. `top_issues` lists up to five open issues, most severe first. `swarm_status` reports the same reason. `swarm_job_status` gives a short summary without model or provider text.

**Decision retries.** Planning, decomposition, review and integration get at most three attempts each. A correction goes to the same agent with the validation error. Each attempt uses the shared call guard and budget. The server checkpoints the count before the call and records an `autonomy_decision_retry` event with a reason code. See `decision_retries` for the cumulative count. If a correction is still malformed, the next model in the fallback chain is tried. Requests for tools, permissions, budgets or another team's specialists end the run without a retry. A model's claim about a human gate or a failed check is ignored.

**Combined code review.** For autonomous code changes, we recommend `"change_review": "full"` alongside required build and test gates. It adds team reviews, then separate correctness, security, tests and consistency passes. Off by default. Check the [coverage limits, findings and mock costs](docs/execution.md#combined-code-review) before budgeting a run.

**Pull request output.** Set `execution.pull_request` to turn a delivery into a local branch with one commit per team and a [description backed by evidence](docs/execution.md#pull-request-output). You review and push it.

**Batched review.** In autonomous runs, a lead reviews up to four ready tasks per call. Private work and revisions stay separate, and large changes share a call with fewer others. The 46-task mock benchmark used 72 calls instead of 102. In a small live check with one model, reviews in fours caught 8 of 8 planted defects in 16 code tasks without false alarms. Single reviews did the same with 2.2 times the input. Set `"limits": { "review_batch_size": 1 }` to review each task alone. See [batching and the optional quality check](docs/execution.md#batched-review).

**Independent review.** The default `review_policy` is `different_agent`. Each task keeps its authors across revisions and handoffs. A host-supplied reviewer is an asserted identity. Choose `different_family` for autonomous review on a model family distinct from every recorded author. This requires known families and excludes manual verdicts. Repeat it on resume. See [review routing and evidence](docs/execution.md#independent-review).

**Verified partial delivery.** Set `partial_delivery: true` at initialization or on a new autonomous run. On a pause or early stop, `partial_delivery.teams` contains artifacts only for teams with every task accepted, including optional tasks, and `partial_delivery.missing` explains exclusions. Task dependencies, incoming contracts and artifact references must lead to verified work. Cycles and unknown sources stay out. By default a gate covers the whole swarm. Add `"teams": ["api", "web"]` to limit its scope. A pending, stale or failed gate withholds the covered teams and their downstream dependents. Full delivery still requires every gate. The server cannot track undeclared dependencies such as shared files.

A partial result has `partial: true` and `delivered: false`. Both flags are false when nothing qualifies. Only `delivered: true` means full delivery. With this option, integration round exhaustion pauses the run. Continue with a higher `max_integration_rounds` after addressing missing work. Explicit termination, failures and hard budget stops remain final. Without this option, termination retains the original diagnostic results.

[Compare old and new behaviour](docs/execution.md#compare-old-and-new-behaviour) with a required command gate over shared fixtures.

**Test reports.** A required command gate can check [JUnit XML or JSON counts](docs/execution.md#suite-reports) as well as the exit code.

**Rubric gates.** Use [named criteria](docs/execution.md#rubric-gates) for quality judgments. The runtime checks each score. These gates never satisfy minimum trust.

**Minimum gate trust.** Set `minimum_gate_trust` to `executable` or `executable_or_human` at initialization. Every gate must qualify and the plan must have at least one. Repeat the policy on `swarm_resume`. See [gate policy and recovery](docs/execution.md#minimum-gate-trust).

**Automatic checkpoints.** New autonomous runs save their state to `auto-<time>-<id>.json` in the checkpoint directory. The result includes the name as `checkpoint_path`. These files contain project data and the server never deletes them, so remove old ones yourself. If the directory isn't writable, the run continues without a checkpoint and says so in `notes`.

**Run statuses.** The result's `status` is one of `delivered`, `awaiting_human`, `terminated`, `failed`, `budget_exhausted`, or `call_cap_reached`. `awaiting_human` covers both pending `requires_human` gates (or an orchestrator `escalate_human`) and the safe pause after a restart when interrupted tasks await your retry decision. The summary includes topology, task counts by status, `calls_by_tier`, `total_model_calls`, `peak_concurrent_calls`, the budget snapshot, gate results, escalations, pending human gates, open issues, and (in full mode) the final deliverable when delivered — never raw prompts or registry secrets. `calls_by_tier` and `total_model_calls` count recorded provider *attempts* (`call_logs` entries), not raw provider round-trips.

**Human gates.** A gate with `requires_human: true` can only pass via a recorded human decision. While one is pending, the run pauses with `status: "awaiting_human"` and `pending_human_gates`; no delivery happens. Collect the user's decision, then continue:

```json
{ "swarm_id": "sw_...", "result_mode": "summary", "human_gate_results": [{ "gate_id": "gate_release", "passed": true, "notes": "Approved by user" }] }
```

**Delivery preconditions.** Even when the orchestrator model claims every gate passes, the runtime refuses delivery unless at least one specialist call executed successfully, every required (non-optional) team has *all* of its tasks accepted, and every gate has passing evidence. Refusals consume an integration round. By default, exhausting rounds terminates the run.

**Queue drain & recovery.**

- `swarm_run_queued { swarm_id }` — unblocks `pending_deps` tasks whose dependencies are accepted and executes every eligible queued task (per-agent serialization, global concurrency cap, budget admission), then returns the `swarm_status` summary. Useful after host-driven dispatches with `execute: false` or unmet dependencies.
- `swarm_resume { checkpoint_path }` — loads a checkpoint written via `checkpoint_path` (must stay inside the checkpoint directory and end in `.json`), validates it, restores budget accounting, and reconciles state: accepted work is never re-executed; a task caught mid-execution is marked `failed` with a durable `interrupted_at` marker (failed-interrupted) because the outcome of the interrupted call is unknown. Nothing is re-run automatically.

**Explicit safe retry after reconciliation.** After `swarm_resume`, continue with `swarm_run_autonomous { swarm_id }`. If interrupted tasks exist and you did not opt in, the run pauses with `status: "awaiting_human"`, warning issues, and notes listing each interrupted task — no lead loop runs and no duplicate replacement tasks are dispatched. Inspect those tasks, confirm with the user that re-execution is safe (the interrupted call's side effects are unknown), then consent explicitly:

```json
{ "swarm_id": "sw_...", "retry_interrupted": true }
```

Consented retries reuse the **same task ID, spec, review history, and artifact lineage** (never a replacement task) and are bounded at **3 provider executions per task** (the interrupted attempt counts). A task at the cap stays `failed` with an error issue and an escalation for manual resolution. Accepted work is never re-executed, with or without consent.

### Tools (23)

| Tool | Primary Caller | Purpose |
|---|---|---|
| `swarm_init` | User / Client | Start a swarm. Accepts shorthand `specialist_model` or full `models` + `model_bindings`. Classifies request, runs 7-point validation, returns data disclosure, orchestrator prompt, and `suggested_plan` (or `meta_prompt`). `reference_material` takes up to 100 texts the work depends on. In autonomous runs, planners and leads see up to 24,000 characters in total, with longer items cut and marked, and leads choose the items for each task. |
| `swarm_plan` | Orchestrator | Use the suggested plan (`swarm_id`), resize it (`teams`), or validate and lock a complete `SwarmPlan` (teams, specialist counts, contracts, integration order, gates, style guide). Supports `strict_staffing: true`. |
| `swarm_validate_plan` | Orchestrator | Check a candidate plan without installing it. Returns `valid`, every error with its field path, warnings and the active limits. |
| `swarm_spawn_team` | Orchestrator | Instantiate one `team_id` or all planned teams, previewing resolved model aliases and assembling Team Lead prompts. |
| `swarm_dispatch` | Team Lead | Assign a task to a specialist (`depends_on`, `model` override, `private`, `optional`, `requires_vision`, `reference_material`, `output_schema`, `execute: true\|false`). With `execute: true` (default) the scheduler runs the task and returns it settled (`awaiting_review`/`blocked`/`failed`/`frozen_budget`); `execute: false` only enqueues and assembles the prompt. |
| `swarm_status` | Any | Inspect phase, team counts, task statuses, open issues, token/cost budget snapshot, admission mode (`budget_mode`), in-flight reservations (`budget_reserved`), outstanding overshoot exposure (`budget_exposure`), cumulative truthful overspend (`budget_overspend`), and fallbacks taken. |
| `swarm_review` | Lead / Orchestrator | Submit `accept`, `revise` (optional `auto_redispatch: true`), or `reject` with `feedback[]`. Only `awaiting_review` tasks with a deliverable are reviewable. On `accept`, dependent tasks are unblocked **and executed automatically** with upstream artifacts injected. |
| `swarm_review_change` | Orchestrator | Have [independent reviewers](docs/execution.md#review-a-swarm-you-drive-yourself) check all accepted code together. The server calls them, or hands out briefs for your subagents. Blocking findings, open reviews and later unreviewed work stop `swarm_merge`. Correct a task with `replaces` on `swarm_dispatch`. |
| `swarm_message` | Any (within rules) | Send a message along an allowed channel; mechanically enforced and logged to the blackboard. `to: "team:{id}"` reaches the lead only; `to: "team:{id}:all"` fans out to one direct record per recipient with independent receipts. External senders are provenance-checked: autonomous swarms accept only `from: "user"`; host-driven swarms mark host-asserted agent senders (`sender_provenance`). |
| `swarm_contract_update` | Lead / Orchestrator | `propose`, `approve`, or `reject` a mid-run interface contract change; bumps contract version on approval. |
| `swarm_merge` | Orchestrator | Combine accepted deliverables in `integration_order`, evaluate gates, and publish `swarm://{id}/final`. Blocked (throws) when no deliverables are accepted, a required team is incomplete, or any gate fails; `requires_human` gates need an explicit passing `gate_results` entry. |
| `swarm_list_profiles` | User / Client | List built-in and custom role profiles (`include_details: true` for full templates). |
| `swarm_register_profile` | User / Orchestrator | Add or update a custom `RoleProfile` (e.g., generated via the unknown-domain meta-prompt). |
| `swarm_list_models` | User / Orchestrator | List registered aliases, tags, cost tier, context window, capabilities, `api_key_configured` status, and usage. |
| `swarm_register_model` | User / Client | Add or update a named model alias at runtime (globally or scoped to a `swarm_id`). |
| `swarm_set_binding` | User / Client | Update a `tier`, `team`, or `role` binding mid-run (applies to tasks not yet dispatched). |
| `swarm_terminate` | User / Orchestrator | Stop a swarm and return partial integrated results (`status: "partial_terminated"`). |
| `swarm_run_autonomous` | User / Client | One-request autonomous run (`request`) or continuation (`swarm_id`, optionally with `human_gate_results` or `retry_interrupted`). Orchestrator and leads reason via real model calls; shared budget/call cap; strict gates; returns a redacted run summary. See [Autonomous Runs](#autonomous-runs). |
| `swarm_log` | User / Client | Page through swarm events with payloads by cursor and optional event type. |
| `swarm_job_status` | User / Client | Poll a background job and page through event metadata. |
| `swarm_watch` | User / Client | Show a swarm that another building-blocks process runs, from its checkpoint file. Read-only. Only over stdio, and not with `BUILDING_BLOCKS_VIEWER=off`. |
| `swarm_job_cancel` | User / Client | Request cancellation and return the current job state. |
| `swarm_run_queued` | User / Orchestrator | Execute all queued specialist tasks whose dependencies are accepted (automatic downstream execution); returns the status summary. |
| `swarm_resume` | User / Client | Restore a swarm from a checkpoint file (path confined to the checkpoint directory). Accepted work is preserved; interrupted tasks are marked failed-interrupted and retry only via `swarm_run_autonomous { swarm_id, retry_interrupted: true }`. |

### Resources (13)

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
| `swarm://{id}/artifacts/{ref}` | One accepted deliverable by the hash in its `artifact_ref` |
| `swarm://{id}/final` | Integrated `FinalDeliverable` |
| `swarm://{id}/log` | Events, decisions, tool calls, and sanitized call logs |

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
│   ├── gateway/                      # Optional authenticated loopback HTTP transport
│   ├── server.ts                     # McpServer wiring: 24 tools, 13 resources, 3 prompts
│   ├── version.ts                    # Package version reported over MCP
│   ├── types.ts                      # Shared domain, routing, adapter, and state types
│   ├── security.ts                   # Env-var validation, secret redaction, data disclosure
│   ├── adapters/
│   │   ├── base.ts                   # ProviderAdapter interface, AdapterRegistry, HTTP/error helpers
│   │   ├── inherit.ts                # Host MCP sampling adapter (sampling/createMessage)
│   │   ├── anthropic.ts              # Anthropic Messages API adapter
│   │   ├── openai.ts                 # OpenAI Chat Completions adapter (shared helper)
│   │   ├── google.ts                 # Google Gemini GenerateContent adapter + schema sanitizer
│   │   ├── openai-compatible.ts      # Ollama / vLLM / LM Studio / gateway adapter
│   │   ├── local-agent.ts            # Installed Claude Code as a model, without its own tools
│   │   ├── semaphore.ts              # Counting semaphore with direct slot handoff
│   │   ├── mock.ts                   # Deterministic mock adapter for testing/dry-runs
│   │   └── index.ts                  # Default AdapterRegistry factory
│   ├── profiles/
│   │   ├── builtins.ts               # 7 built-in role profiles & min_staffing floors
│   │   ├── registry.ts               # ProfileRegistry, classifier, adaptive plan generator
│   │   ├── staffing.ts               # Deterministic plan scaling toward staffing targets
│   │   └── examples.ts               # Worked MEDIEVAL_KNIGHT_EXAMPLE plan
│   ├── prompts/
│   │   └── assembler.ts              # L0–L7 prompt builders, meta-prompt, envelope schema
│   ├── routing/
│   │   ├── router.ts                 # Config normalization, 7-point validator, precedence resolver
│   │   └── pipeline.ts               # BudgetTracker, ConcurrencyScheduler, CallPipeline
│   ├── tools/
│   │   ├── command.ts                # Fixed-argv command runner with timeout and process-tree cleanup
│   │   ├── workspace.ts              # Path confinement, file operations, operator execution settings
│   │   └── specialist-tools.ts       # Tool definitions, per-role grants, artifact references
│   ├── swarm/
│   │   ├── gate-checks.ts            # Executable gate checks and evidence freshness
│   │   ├── coordinator.ts            # SwarmCoordinator lifecycle, task state machine, scheduler, artifacts, messaging, checkpoints & resume
│   │   ├── autonomy.ts               # Autonomous runtime: orchestrator planning/integration, lead decompose/dispatch/review loops
│   │   └── autonomy-runtime.ts       # Shared call guard, mailboxes, artifact propagation, decision schemas, persisted autonomy state
│   ├── viewer/live.ts                # Serves the viewer page with live swarm data on loopback
│   └── viewer/panel.ts               # Compact swarm state for the in-chat panel (MCP Apps)
├── viewer/                           # Standalone swarm viewer: demos, source, checkpoint fixtures, and tests
├── tests/
│   ├── routing.test.ts               # Precedence, hints, privacy, cycles, assisted mode, redaction
│   ├── pipeline.test.ts              # Repair, strategy ladder, actions fallback, budgets, concurrency
│   ├── coordinator-and-mcp.test.ts   # Full E2E in-memory MCP lifecycle & messaging enforcement
│   ├── coordinator-state-machine.test.ts # Task lifecycle, review guards, DAG scheduling, artifact propagation
│   ├── admission.test.ts             # Budget reservation/settlement & concurrency under parallel load
│   ├── contention.test.ts            # Budget admission waiting: pending settlements, bounded/abortable waits, FIFO fairness, fail-fast cases
│   ├── reassessment.test.ts          # Regression probes for the independent reassessment findings
│   ├── profile-matrix.test.ts        # 8 profiles x 4 tiers: classification, staffing floors, routing, prompts
│   ├── profile-fixes.test.ts         # Brief-signal/optional-team fixes and strict-staffing regression probes
│   ├── provider-boundaries.test.ts   # Wire max_tokens clamps, overspend events, swarm-scoped caps, error normalization
│   ├── budget-boundaries-mcp.test.ts # Conservative budget opt-in over MCP: swarm_init & swarm_run_autonomous, invalid-config rejection before any call, checkpoint/resume mode restore, live exposure via swarm_status
│   ├── routing-preview.test.ts       # Spawn/dispatch preview resolution agrees with execution routing
│   ├── recovery.test.ts              # Checkpoint validity, resume reconciliation, no automatic re-execution
│   ├── restart-identity.test.ts      # Task identity across restarts: consented retry, mapping adoption, gate evidence
│   ├── crash-recovery.test.ts        # Real child-process kill mid-call + recovery purely from the durable checkpoint (crash-child.ts helper)
│   ├── dependency-graph.test.ts      # Self/duplicate/cycle rejection, persisted-graph validation on resume, blocked-upstream recovery, diamond-DAG drain
│   ├── mailbox-window.test.ts        # Bounded oldest-20 FIFO mailbox windows, proof-bound receipts, overflow/late-arrival preservation
│   ├── message-boundary.test.ts      # MCP sender provenance: impersonation rejection, host_asserted marking, user_only policy, broadcast fanout receipts & team isolation
│   ├── autonomy.test.ts              # Autonomous runtime behavior with mock tier bindings
│   ├── autonomy-gates.test.ts        # Gate enforcement, human pauses, bounded rounds/caps
│   ├── autonomy-receipts.test.ts     # Call-guard admission, mailbox consumption receipts, retry_interrupted wiring
│   ├── final-evidence.test.ts        # Integration round telemetry and persisted autonomy_completed checkpoint evidence
│   ├── healing.test.ts               # Blocked work, fair assignment and explicit evidence
│   ├── jobs.test.ts                  # Session job lifecycle and progress
│   ├── gateway.test.ts               # Loopback transport and session isolation
│   ├── autonomy-stdio.test.ts        # Compiled stdio entrypoint: 23-tool list & runtime tool errors
│   ├── roundtrip-observability.test.ts # Generated all-tier checkpoint on disk fed through the viewer's derive/timeline
│   ├── roundtrip-routing.test.ts     # Spawn preview aliases equal executed/logged aliases for the whole roster
│   ├── execution.test.ts             # Workspace confinement, tool grants, commands, executable gates, artifact references
│   ├── live-viewer.test.ts           # Live viewer page: access checks, updates, redaction, shutdown
│   ├── phase0.test.ts                # Failure reasons, automatic checkpoints, plan validation, provider smoke runner
│   └── roundtrip-sampling.test.ts    # MCP sampling round trips: dispatch, all-tier orchestration, repair accounting, fail-closed without sampling
├── package.json
├── tsconfig.json
├── AGENTS.md                         # Repository guide for AI coding agents
├── CHANGELOG.md                      # Release notes
├── CONTRIBUTING.md                   # Contribution guidelines
├── SKILL.md                          # Agent skill instructions for using building-blocks
├── skills/stop-before-merge/SKILL.md # Agent skill: check, report and ask the user right before any merge
└── LICENSE                           # GNU General Public License v3.0
```

### Built-In Profile Staffing Defaults

"Teams" counts all team templates in the profile (core + cross-cutting QA/review); suggested plans select from them by brief signals and complexity, within `max_teams`.

| Profile ID | Orchestrator Title | Teams | Min Staffing (`S` / `M` / `L` / `XL`) |
|---|---|---:|---|
| `3d_character` | Art Director / Overall Supervisor | 11 | 5/10 · 8/20 · 9/24 · 10/28 |
| `code_change` | Tech Lead | 1 | 1/1 · 1/1 · 1/2 · 1/4 |
| `software_project` | Principal Engineer / Tech Lead | 8 | 2/4 · 4/10 · 7/20 · 7/24 |
| `research_report` | Editor-in-Chief / Research Director | 8 | 4/8 · 6/14 · 6/17 · 8/22 |
| `creative_writing` | Showrunner / Executive Editor | 5 | 4/9 · 5/14 · 5/17 · 5/20 |
| `data_analysis` | Head of Analytics | 6 | 4/8 · 5/13 · 5/14 · 5/18 |
| `marketing_campaign` | CMO / Creative Director | 5 | 4/8 · 5/14 · 5/15 · 5/18 |
| `game_design` | Game Director | 7 | 4/9 · 6/15 · 6/18 · 7/22 |

### How big should a swarm be?

Swarms pay off when the work splits into parts that don't wait for each other, such as migrating many files or auditing a repository. A single agent usually makes one small change for fewer tokens. Each extra team adds planning and review calls, so the server suggests the fewest teams that fit:

- **Changing existing code** uses `code_change`: engineers who each take one part from edit to test. The size follows how much code the request touches. Its lead splits the work by file, and more engineers join when parts can run side by side. For a wide change, the planner may first split it into areas.
- **Building something new** uses `software_project`. Small and medium projects leave out departments the request doesn't mention, such as infrastructure, docs and observability. `L` and `XL` include them.

Set `complexity`, `profile_hint`, `staffing` or `constraints.must_include_teams` to choose for yourself. `npm run bench:sizes` shows what the suggested staffing costs for typical requests, using a mock model that gives every specialist one task. Tokens are estimated as characters divided by four:

| Request | Calls before | Calls now | Estimated input tokens before | Now |
|---|---:|---:|---:|---:|
| Fix a typo | 60 | 3 | 73,706 | 2,847 |
| Add input validation | 51 | 3 | 62,200 | 2,835 |
| Migrate 60 components | 60 | 13 | 73,517 | 13,492 |
| Build a REST API | 51 | 25 | 62,194 | 39,658 |
| Build a full-stack app | 60 | 31 | 73,486 | 50,485 |

When you drive the swarm yourself, `swarm_plan` takes the suggested plan with only `swarm_id`. Add `teams` to resize it, for example `[{ "team_id": "ui", "specialists": 4 }, { "team_id": "core", "after": ["ui"] }]`. A new ID copies the suggested team named in `like`, with its people, tool limits and gates. In an autonomous run, a team with `after` starts only when those teams' work is accepted, also during rework. If you dispatch tasks yourself, keep that order yourself.

### Limits and retention

Swarm limits must be positive integers, except for the boolean `require_gate_evidence`. Initialization and recovery enforce these ceilings.

| Limit | Maximum |
|---|---:|
| `max_teams` | 128 |
| `max_specialists_per_team` | 128 |
| `max_concurrent_specialists` | 256 |
| `max_review_rounds` | 100 |
| `token_budget_total` | 100,000,000 |
| `timeout_seconds_per_task` | 86,400 |
| `max_tool_iterations` | 256 |

Model limits allow up to 1,024 concurrent requests, 1,000,000 requests per minute and 500,000,000 tokens per minute. These are configuration bounds. They do not add rate enforcement.

Each coordinator retains the last 128 eligible finished swarms in completion order. Open swarms, active runs, queued jobs, running or queued tasks and pending merges stay in memory. A failed checkpoint write also keeps the record in memory. Cleanup runs on final saves and when listing swarms. It releases the checkpoint lock and leaves the file intact. Use `swarm_resume` with the saved path to reopen a finished swarm. Without a checkpoint, eviction permanently removes detailed results and history. Set `checkpoint_path` for manual runs you need to keep. Autonomous runs save automatically unless you opt out. Background job summaries and event metadata have their own retention window.

**Migration.** Use a distinct custom ID with `swarm_register_profile`. Only operator configuration can override built-ins. For `output_schema`, use RE2 syntax for `pattern` and `patternProperties` (up to 1,024 UTF-16 code units per pattern). Replace lookarounds and backreferences with separate constraints. RE2JS matches in linear time for a fixed pattern without native dependencies. Its syntax and Unicode semantics can differ from JavaScript. Update incompatible limits and patterns before submitting work or recovering an older checkpoint.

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
          │  CallPipeline   │  atomic budget reservation → concurrency locks → prompt adapter
          │                 │  → strategy ladder → adapter.complete → Ajv validate
          │                 │  → 1x repair → retry/fallback → settle usage → safe log & events
          └────────┬────────┘
                   ▼
  [ inherit | anthropic | openai | google | openai_compatible | custom ]
```

Every model call — specialist execution in both modes, plus orchestrator/lead reasoning in autonomous mode — goes through this same pipeline, so budget, concurrency, fallback, and logging rules apply uniformly across tiers.

### Autonomous Runtime

`src/swarm/autonomy.ts` + `src/swarm/autonomy-runtime.ts` implement the server-side execution loops:

- **Orchestrator loop**: one planning decision (`approve_suggested` / `adjust_suggested` / `submit_plan` / `abort`), skipped for an `S` code change with one team, unless there is mail or the planner assigns models, then up to `max_integration_rounds` integration decisions (`deliver` / `rework` / `escalate_human` / `terminate`). Rework sends targeted instructions to named team leads and re-runs their loops, bounded by `max_rework_rounds`. Each target must dispatch fresh mandatory work. The runtime forwards the instruction in `inputs.required_rework` and requires acceptance of every mandatory task in that batch. A lead that responds with `complete`, `request_input` or `escalate` without new work leaves the run awaiting human input. Continuation retries outstanding requests within the remaining lead rounds, even after mailbox receipt. Older unfinished checkpoints that recorded rework rounds without request mappings cannot be verified and require a new swarm.
- **Lead loops** (parallel across teams): decompose the mandate into narrow tasks (at most twice the specialist count per batch and four times that count across all rounds for the team), order them with local dependency indices, dispatch through the shared scheduler, review each deliverable against its acceptance criteria with bounded revision rounds, then consume mailbox messages / unblock tasks in up to `max_lead_rounds` follow-up rounds. A lead can `escalate` or `request_input` instead of dispatching. In an `S` or `M` plan, a team with one specialist gets its task without this call when there is nothing to decide: no contracts or order with other teams, no reference material, no mail or rework, and a request of at most 4,000 characters. The specialist starts with the contents of the files the request names. Its lead still reviews the work. A lead whose inputs all come from unfinished teams is asked only when they are done, unless a contract lists its `fields`, which is enough to start on. A lead sees what the other teams own and the accepted work of the teams it builds on, and names in `depends_on` the results each task needs. If it asks for input while a contracted upstream team is still working, the runtime waits for that team and asks the lead again with the accepted result. Each batch, including rework, must fit the remaining capacity and match the team roster. Use zero-based `depends_on_local` indices within the new batch and `depends_on` for existing task IDs. Invalid references, cycles and excess tasks fail the batch before dispatch. Delivery requires every mandatory lead plan entry to map to a distinct accepted task, including after continuation.
- **Shared call guard**: one semaphore sized by `limits.max_concurrent_specialists` (default 16) covers *all* tiers; provider/model locks inside `CallPipeline` still apply underneath. `max_model_calls` (default 400) is checked at admission of each guarded operation (a tier reasoning call, a specialist dispatch or review action, or a queued-task drain): admission is refused once **either** the admitted logical executions **or** the recorded provider attempts (`call_logs` entries) reach the cap. The cap is therefore exact for logical executions and a floor for provider activity — the last admitted operation can still add retry/fallback attempts and tool/repair round-trips, bounded by the retry policy and `max_tool_iterations`. Hitting the cap terminates the run (`call_cap_reached`); budget exhaustion terminates it as `budget_exhausted`.
- **[Specialist updates](docs/communication.md)**. Tasks announce their intent at start. Specialists can report decisions, interface changes, warnings and blockers in `updates` or during tool turns with `peer_update`. Direct questions work within a team and across shared contracts. Updates are untrusted and scoped by relevance and privacy. Set `limits.communication` to `false` to disable this path. The MCP tool list and external sender rules stay the same.
- **Mailboxes & receipts**: messages are append-only on the blackboard. Specialist executions consume only unconsumed messages addressed directly to the executing agent; `team:{id}` addresses are not consumed by specialist mailboxes (they resolve to that team's lead in the reasoning runtime), while the explicit `team:{id}:all` broadcast fans out into per-recipient direct records that are consumed and receipted individually. Orchestrator/lead reasoning loops keep per-agent consumption cursors. Consumption is recorded exactly once per message — `consumed_by`/`consumed_at` on the message plus a `message_consumed` event — and consumed messages are never re-delivered or re-stamped. Reasoning prompts carry a bounded FIFO window of the **oldest 20** pending addressed messages (bodies truncated to 600 characters), captured *before* the model call. Receipts are proof-bound to that snapshot: only the messages actually placed in the prompt are acknowledged on success, while overflow beyond the window and messages arriving during the awaited call stay pending for later rounds. A failed reasoning call produces no receipts and never advances the cursor; cursors advance monotonically to the window's end (regression: `tests/mailbox-window.test.ts`).
- **Artifact propagation**: accepted upstream deliverables are injected into dependent task inputs and lead context, bounded to 4 artifacts per source team, 8 total, 2,000 characters each (larger deliverables become truncated previews).
- **Restart identity**: lead task IDs are preallocated and the plan-index → task-ID mapping is checkpointed *before* the dispatch/provider call. After a crash, reconciliation adopts recorded tasks (matching by mapping, or by objective + role for older checkpoints) instead of creating duplicates; a mapped-but-missing task is re-dispatched under the same preallocated ID. Interrupted tasks retry only with explicit `retry_interrupted` consent, under the original task ID and a 3-execution attempt bound.
- **Blocked specialist recovery**. In a follow-up, a lead can issue `{"action":"resolve_blocked","resolution":{"task_id":"<id>","guidance":"Use UK spelling per the brief."},"rationale":"Clarify the requested convention."}`. Only a specialist that returned a blocked envelope in that team with accepted dependencies qualifies. The lead's answer becomes a task constraint. The same specialist retries under the original ID, budget, call cap and review process. Identical needs stop recovery immediately after a retry. Changing needs permit at most two retries per task within the follow-up limit. Unresolved blockers escalate to the orchestrator. The checkpoint records attempt counts and `autonomy_recovery_*` events. Failed or interrupted calls never qualify for this mechanism.
- **Persisted state**: round counters, lead plans/dispatch maps and task-ID mappings, mailbox cursors, human-gate decisions, and escalations live in the blackboard (`kv.autonomy`, version 1) and are checkpointed, so continuing after a pause or `swarm_resume` does not duplicate accepted work. The `autonomy_completed` event is emitted *before* the final checkpoint write, so the saved state carries the run's completion status and recorded call count (regression: `tests/final-evidence.test.ts`). The INTEGRATE decision context reports the current integration round (`integration_round`) and the rounds remaining after it (`rounds_left`), matching the persisted counter and the emitted decision events.
- **Decision contracts**: tier reasoning calls must return strict JSON decision objects (Ajv-validated through the pipeline); the runtime executes decisions mechanically — reasoning models do not call tools themselves.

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
2. **`tool_forced`** — Registers an internal `__submit_structured_output` tool and forces the model to call it (`anthropic`, tool-capable models). When an Anthropic model refuses to be forced, the prompt asks for the call instead.
3. **`json_mode`** — Provider guarantees valid JSON syntax. The schema goes into the prompt.
4. **`prompt_only`** — Appends the schema and strict JSON-only instructions (default for `openai_compatible` and `inherit`).

Every rank still strips markdown code fences, parses JSON, validates with **Ajv**, and re-prompts **once** on the same model with the exact error if validation fails before escalating down the fallback chain.

**What `call_logs` record.** One entry per provider *attempt*: each retry on a model and each hop down the fallback chain adds an entry (with `attempt` and `fallback_from`). Tool-loop iterations and the repair re-prompt inside one attempt are **aggregated** into that attempt's entry — its `usage` and `cost_units` are the reconciled totals of all round-trips in the attempt, not separate entries. Failed attempts log zero usage with the normalized error. So `call_logs.length` counts attempts, while raw provider round-trips can be higher; `calls_by_tier`, `total_model_calls`, and the viewer's per-tier call counts all count these entries.

### Built-In Provider Adapters

| Adapter ID | Endpoint / Transport | Default `structured_output` | Default `tool_calling` | Auth Env Default |
|---|---|---|---:|---|
| `inherit` | MCP `sampling/createMessage` | `none` | `false` | n/a |
| `claude_code` | Installed `claude` program | `none` | `true` (as text) | its own sign-in |
| `anthropic` | `POST /v1/messages` | `tool_forced` | `true` | `ANTHROPIC_API_KEY` |
| `openai` | `POST /chat/completions` | `native_schema` | `true` | `OPENAI_API_KEY` |
| `google` | `POST /models/{id}:generateContent` | `native_schema` | `true` | `GOOGLE_API_KEY` |
| `openai_compatible` | `POST {base_url}/chat/completions` | `none` (conservative) | `false` | optional (`null` allowed) |

Any capability flag can be overridden per model entry via `capabilities: { ... }`.

### Coordination & Mechanical Guardrails

- **Messaging (`swarm_message`)**:
  - Specialists may message **only** their own lead (`lead` or `{team_id}_lead`).
  - Team leads may message their specialists, the orchestrator, and **only** other team leads sharing an interface contract.
  - Every message is logged to `swarm://{id}/blackboard`. Messages addressed directly to a specialist are consumed into its next execution prompt (receipts: `consumed_by`/`consumed_at` + `message_consumed` event); autonomous orchestrator/lead loops consume their mailboxes through per-agent cursors with the same receipt evidence. `team:{id}` addresses reach the team's lead only, not specialist mailboxes.
  - **Explicit team broadcast**: `to: "team:{id}:all"` fans out into **one direct record per recipient** (the team's lead plus every specialist), each with its own `message_id`, a shared `broadcast_id`/`broadcast_team`, and an **independent consumption receipt**. Authority mirrors direct routing: orchestrator/user may broadcast to any team, a lead only to its own team, specialists never. Fanout records obey the same scoped consumption and team isolation as direct messages (regression: `tests/message-boundary.test.ts`).
  - **Sender provenance (trust boundary)**: MCP does not authenticate individual agents, so every external `from` is an *assertion*. Each message records `sender_provenance`: `runtime` (in-process runtime send, `from` bound to the executing agent — a specialist's tool call cannot spoof another sender), `host_asserted` (external caller relaying an agent identity on a **host-driven** swarm for manual delegation — allowed for compatibility, but not authenticated), or `user` (external caller sending as the user principal). On **autonomous** swarms, external agent impersonation is rejected with a `message_rejected` event; external callers may only send as `user`. `message_policy: "user_only"` (`swarm_init` / `swarm_run_autonomous`) applies the same user-only restriction to host-driven swarms; it never restricts in-process runtime sends.
- **Task state machine**: Only legal transitions are allowed (`pending_deps → queued → running → awaiting_review → accepted/revision_requested/rejected`, plus `blocked`, `failed`, `frozen_budget` recovery edges); illegal transitions throw. Dependencies must reference existing tasks and form a DAG (cycles are rejected).
- **Review integrity**: Only tasks in `awaiting_review` with a non-null deliverable can be reviewed — a task that never executed cannot be accepted. `revise` past `max_review_rounds` rejects and escalates; `reject` blocks dependent tasks.
- **Role-based dispatch**. Without an explicit `agent_id`, `swarm_dispatch` picks a matching specialist with the fewest queued, running and dependency-waiting tasks. Idle specialists win ties. An explicit `agent_id` must belong to the requested team and match `specialist_role`. Reusing a task ID preserves the original assignment and rejects conflicting roles or explicit agents.
- **Manual evidence policy**. Set `"limits": {"require_gate_evidence": true}` at initialization to require an explicit passing entry in `gate_results` for every gate. By default manual merges may infer a non-human pass from the absence of open blocking issues. Autonomous delivery already requires explicit passing results.
- **Delivery enforcement (`swarm_merge`)**: Refuses to merge an empty swarm (zero accepted deliverables), required teams with unaccepted non-optional tasks, or any failed gate. Only `accepted` tasks contribute artifacts; `awaiting_review` work is never merged. `requires_human` gates pass only via an explicit passing `gate_results` entry.
- **Budget admission (`BudgetTracker`)**:
  - Estimated tokens/cost are **reserved atomically before each provider round-trip** (committed + reserved ≤ limits), including retries, repairs, and tool-loop iterations; actual usage is settled afterwards and failed attempts release their reservation.
  - **Bounded waiting on transient contention**: when committed + reserved cannot currently afford a call but in-flight reservations could still settle below their worst-case estimates and free headroom, admission waits for a settlement/release and re-checks instead of failing fast. The wait is bounded (30 s by default; the pipeline bounds it by the call's task timeout) and cancellable via the caller's abort signal; waiters re-check in FIFO enqueue order and hold no reservation of their own, so waiting can never deadlock the calls it waits on. `optional` work and calls that committed usage alone already rules out still fail fast with `budget_exceeded` (regressions: `tests/contention.test.ts`, `tests/admission.test.ts`).
  - **Reservation caveats**: a reservation **shrinks to the remaining headroom** when the full estimate does not fit, but a call is rejected outright when even its prompt estimate (plus minimal cost) cannot be afforded. A shrunk reservation may still settle up to its full estimate, so its overshoot exposure (desired − reserved) is counted against later admissions until it settles or releases — parallel under-reserved calls cannot stack.
  - **Conservative mode (opt-in)**: pass `budgets: { "conservative": true, "worst_case_output_tokens": 2048 }` to `swarm_init` or `swarm_run_autonomous`. Every call then reserves its **full worst case** (prompt estimate + `worst_case_output_tokens`) and is admitted only if that worst case fits entirely in the remaining headroom — reservations never shrink, and the reservation-derived wire cap clamps output to the declared worst case. `worst_case_output_tokens` must be a finite number ≥ 1 (fractions round up) and is only valid with `conservative: true`; invalid combinations are rejected before any provider call (including validation pings). The options persist in checkpoints and are restored by `swarm_resume`, so a resumed run keeps the same admission mode. **Honest guarantee**: for any provider whose actual usage stays within the declared worst case, settled totals stay within `token_budget_total`/`cost_ceiling` — even if the provider ignores the wire cap. Neither mode controls provider billing: usage beyond the declared worst case is recorded truthfully (never hidden or clamped), surfaced as overspend, and blocks every further admission, retry, fallback, tool iteration, and repair. Default mode (no `conservative`) keeps shrink-to-headroom admission with bounded, non-stacking overshoot exposure (regressions: `tests/budget-boundaries.test.ts`, `tests/budget-boundaries-mcp.test.ts`).
  - The wire `max_tokens` is clamped to the reservation's affordable output headroom; a call whose reservation affords zero output tokens is refused with `budget_exceeded` without contacting the provider. When actual usage exceeds a shrunk reservation, a `budget_overspend` event records the overshoot.
  - **Budget observability**: `swarm_status` reports `budget_mode` (`default`/`conservative`), `budget_reserved` (in-flight reservations), `budget_exposure` (how much in-flight calls could still settle beyond their reservations; always zero in conservative mode), and `budget_overspend` (cumulative settled usage beyond reservations). Autonomous run summaries include `budget_exposure` and `budget_overspend` alongside the budget snapshot.
  - **Cached prompts**: tokens read from a provider's cache count fully toward `token_budget_total`, and `usage` shows them as `cached_input_tokens`. They cost the full input rate unless you set `cached_in`, for example `"cost_units": { "claude": { "in": 2, "out": 10, "cached_in": 0.1 } }`. Tool loops on Anthropic models use the cache automatically, and their cost includes the 25% surcharge for storing a prompt.
  - At **80%** of `token_budget_total` or `cost_ceiling`, a warning issue is recorded.
  - At **95%**, `optional: true` tasks are frozen (`status: "frozen_budget"`).
  - If no pending settlement can make the call affordable, or the bounded wait expires, admission fails with `budget_exceeded`.
- **Concurrency enforcement (`ConcurrencyScheduler`)**: One in-flight call per agent identity (held across retries and fallbacks), a per-swarm specialist cap (`max_concurrent_specialists`), and per-provider/per-model caps acquired per attempt with swarm-scoped lock keys (two swarms with different caps never collide). Semaphores hand slots directly to waiters, so bursts cannot exceed caps; queued waits support abort.
- **Checkpoint safety**: `checkpoint_path` must resolve inside `BUILDING_BLOCKS_CHECKPOINT_DIR` (default `<cwd>/.building-blocks-checkpoints`) and end in `.json`. Each save synchronously persists redacted state and a budget snapshot. Large active runs append changes to the same file. It becomes plain JSON again when the run pauses or finishes. See [checkpoint storage](docs/checkpoints.md). See [checkpoint storage and recovery](docs/checkpoints.md).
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
- `swarm_init` returns `data_disclosure` mapping each provider/endpoint to the tiers, teams and roles that may send data to it, including their fallbacks, the models that profile hints pick, and possible reviewers.

---

## Limitations

See the [roadmap](ROADMAP.md) for which of these are being worked on.

- For unapproved keyless destinations outside loopback, the server rejects internal address literals and checks DNS answers before sending to a hostname. The HTTP client resolves the name separately, so DNS rebinding remains possible. Use network egress rules to isolate internal services. Public keyless endpoints and loopback services can still receive task data.

- **In-memory state & explicit resume**: Swarms live in server memory. A checkpoint (automatic for new autonomous runs, or set with `checkpoint_path`) writes atomic, redacted JSON state after each phase and before provider calls, and `swarm_resume` restores a run from that file. Accepted work is preserved; a task caught mid-execution is marked failed-interrupted (its outcome is unknown) and is never re-run automatically — continuing pauses for diagnostics until you pass `retry_interrupted: true`, which retries under the same task ID, bounded at 3 provider executions per task. There is still no automatic reload on server restart — call `swarm_resume` yourself.
- **Bounded execution**. Foreground runs can time out at the client. Background jobs remain tied to the server session. Reasoning stops at configured round and call caps. A blocked specialist can receive limited lead clarification, but missing human input or unresolved dependencies can still prevent delivery.
- **The call cap is a floor for provider activity**: `max_model_calls` is exact for admitted logical executions, but the last admitted execution can still add retry/fallback attempts (each logged) and tool-iteration/repair round-trips (aggregated into their attempt's log entry). Total provider round-trips can therefore exceed the cap, bounded by the retry policy and `max_tool_iterations`.
- **Most gate evidence is model-asserted**: Only a gate with a `check` is verified by the server (see [executable gates](docs/execution.md#3-executable-gates)). For ordinary non-human gates without a rubric the runtime requires passing evidence from the orchestrator and (in strict mode) no open `blocker`/`error` issues, but it cannot independently verify deliverable content quality. `human_gate_results` decisions are caller-declared at the MCP boundary, not authenticated.
- **Message sender identity is bounded, not authenticated**: The server cannot cryptographically verify which agent or user is behind an MCP call. The trust boundary is mechanical: in-process runtime sends are bound to the executing agent (`sender_provenance: "runtime"`); external agent impersonation is refused on autonomous swarms; host-driven swarms accept host-asserted agent senders for manual delegation but mark them `host_asserted` (optionally refused via `message_policy: "user_only"`); `from: "user"` is the accepted external principal channel. A malicious MCP client can still send as `user` — treat blackboard mail from external callers as host/user assertions, not agent-authenticated traffic.
- **One process per server or session**: Over stdio, all tiers run inside one Node process. The HTTP gateway gives each session its own worker process, which separates state but is not an OS sandbox. A single swarm is never distributed across processes; large runs are bounded by the configured concurrency and budget limits, not by independent worker capacity.
- **Estimates at admission time**: Budget reservations use local token estimates (`ceil(chars / 4)`, including tool/schema overhead and tool-argument output); settlement reconciles actual provider usage afterwards, or records local estimates marked `usage.estimated = true` when a provider omits usage.
- **Budgets bound admission, not provider billing**: No mode can control what a provider actually bills. Default mode guarantees committed + reserved ≤ limits at admission time, with bounded non-stacking overshoot exposure from shrunk reservations. Conservative mode (`budgets.conservative` + `budgets.worst_case_output_tokens`) guarantees settled totals stay within the limits **only for providers whose actual usage stays within the declared worst case**; the operator declares that bound. Usage beyond it is always recorded truthfully, surfaced via `budget_overspend`/`swarm_status`, and stops all further spend — it is never hidden or clamped.
- **Provider streaming**. Set `capabilities.streaming: true` on an OpenAI-compatible model entry to consume streaming responses from a compatible endpoint. MCP progress exposes metadata only. The pipeline assembles the response before structured validation and review.
- **Heuristic token counting**: Pre-call context checks and providers that omit `usage` use a local `ceil(chars / 4)` approximation (marked `usage.estimated = true`); tool-only responses estimate output from tool arguments, not zero.
- **Provider coverage**: The test suite uses mock models and loopback servers. Run `npm run smoke` with your own keys to check a real provider with one small capped mission. It spends money.
- **Config-only startup validation**: Built-in adapters' `validate()` checks required fields and presence of the configured environment variable rather than issuing a billable test request.
- **Zero-SDK REST adapters**: `anthropic`, `openai`, and `google` call standard HTTP endpoints directly via `fetch`. Provider-specific newer endpoints (e.g., OpenAI Responses API) or beta headers can be added by extending or registering a custom adapter.
- **Host sampling depends on the client**: If your MCP client does not support `sampling/createMessage`, the server cannot invoke the `host` model—it either uses `host_model_fallback` or relies on the client agent driving the orchestrator/lead tools directly. In an autonomous run without client sampling, a planner or lead tier that you leave unbound uses the specialists' model. A tier bound to `host` keeps your fallbacks.
- **Commands aren't sandboxed by default**: [Execution](docs/execution.md) confines file tools to a workspace, but configured commands run with your user's permissions unless you [run them in a container](docs/execution.md#run-commands-in-a-container). Specialists share files by default. Set `execution.isolation` to `"task"` for [separate copies and merging on acceptance](docs/execution.md#separate-task-workspaces). Without a container, commands can still modify shared dependencies. Other tools, such as Blender or a browser, still have to be run by the host agent.

---

## Troubleshooting

| Symptom / Error | Cause | Fix |
|---|---|---|
| `swarm_init validation failed` | One or more of the 7 checklist checks failed (all are listed together). | Address each bullet—typically missing `tiers.specialist`, unknown alias, fallback loop, or unset API key env var. Use `skip_validation_pings: true` for offline planning. |
| `api_key_env must be an environment variable NAME` | A raw API key (like `sk-...`) was passed instead of the env var name. | Export the key in your shell/MCP client `env` block and pass `"api_key_env": "OPENAI_API_KEY"`. |
| `MCP client does not advertise sampling` | `host` (`inherit`) is bound, and the client lacks MCP sampling. | Set `host_model_fallback` to a registered alias, bind `tiers.orchestrator`/`tiers.team_lead` to a provider alias, or drive orchestrator/lead steps from the host agent directly. |
| `Messaging rule violation: specialist ... may ONLY message their own lead` | A specialist tried to message another specialist or another team. | Route through `to: "lead"`. For cross-team communication, have the team lead message a contract-paired lead or the orchestrator. |
| `Sender provenance violation: swarm ... is autonomous` | An external MCP caller claimed an agent `from` on an autonomous swarm (direct or broadcast). | Send as `from: "user"`; agent messages are produced by the in-process runtime. On host-driven swarms, host-asserted agent senders are allowed (marked `host_asserted`) unless `message_policy: "user_only"` is set. |
| `not in the approved model_pool` / `exceeds cost_ceiling` | In `assisted` mode, `SwarmPlan` picked an unapproved alias or projected cost was too high. | Restrict `lead_model`/`model` to aliases in `model_pool`, assign cheaper models, or raise `budgets.cost_ceiling`. |
| `Output failed validation after repair attempt` (`output_malformed`) | A smaller/local model returned invalid JSON twice in a row. | Add a strict `prompt_adapters[alias].append_system`, attach a stronger model in `fallbacks`, or enable `capabilities.structured_output: "json_mode"` if your server supports it. |
| `Budget is at >=95%; optional work is frozen` | Token or cost usage hit the 95% guardrail. | Complete required (`optional: false`) deliverables only, or increase `budgets.token_budget_total` / `cost_ceiling` on the next run. |
| `No capable model available ... lacks "private" tag` | A `private: true` task (or `default_private: true`) had no `"private"`-tagged model in its chain. | Register a local model (e.g., Ollama via `openai_compatible`) with `"tags": ["private"]` and bind it or add it to `fallbacks`. |
| Local Ollama/vLLM fails tool calls | `openai_compatible` defaults to `tool_calling: false` and `structured_output: "none"`. | Explicitly set `capabilities: { tool_calling: true, structured_output: "json_mode" }` on the registry entry only after verifying your server and model support them. |
| `swarm_merge blocked (...)` | No accepted deliverables, a required team has unaccepted non-optional tasks, or a gate failed. | Complete and accept the remaining required work, then merge with explicit `gate_results`; `requires_human` gates need a passing user sign-off. |
| `Task ... is not reviewable` | A review verdict was submitted for a task that never executed or is not in `awaiting_review`. | Execute the task first (`swarm_dispatch` / `swarm_run_queued`); only tasks with a deliverable in `awaiting_review` can be reviewed. |
| `status: "awaiting_human"` in an autonomous run | A `requires_human` gate is pending, the orchestrator chose `escalate_human`, or (after a resume) interrupted tasks await retry consent. | For gates: read `pending_human_gates`, collect the user's decision, continue with `swarm_run_autonomous { swarm_id, human_gate_results }`. For interrupted tasks: read the notes/issues listing them, confirm re-execution is safe with the user, then continue with `{ swarm_id, retry_interrupted: true }`. |
| `Interrupted task ... exceeded the retry attempt cap` | A failed-interrupted task already used its 3 provider executions; the runtime refuses further replay. | Resolve the task manually (inspect its partial state, re-scope the work, or dispatch a new task); the escalation is recorded in the run summary. |
| `Delivery refused by runtime gates` (autonomous notes) | The orchestrator claimed delivery, but preconditions or gate evidence failed. | Inspect the run summary's `notes` / `open_issues`, address the problems, and continue the run with `{ swarm_id }`. |
| `Autonomous run reached max_model_calls` | The shared cross-tier cap was hit — admitted logical executions or recorded provider attempts reached the limit (the error reports both counters). The swarm terminated with partial results. | Raise `max_model_calls`, reduce staffing/rounds, or start a new run. Partial results remain in `swarm://{id}/final`. |
| `checkpoint_path must stay inside ...` | The path escapes the checkpoint directory or does not end in `.json`. | Use a relative name like `run.json`, or set `BUILDING_BLOCKS_CHECKPOINT_DIR` to the directory you want. |

---

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. If you are an AI coding agent working on this repository, see [AGENTS.md](AGENTS.md) for codebase conventions and invariants.

---

## License

Licensed under the **GNU General Public License v3.0 (GPL-3.0-only)**. See [LICENSE](LICENSE) for the full text.
