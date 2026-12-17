---
name: building-blocks-mcp
description: >-
  Orchestrate multi-layered, role-adaptive agent swarms (Orchestrator, Team Leads,
  and Specialists) using the Building-Blocks-MCP server. Use when a complex task
  benefits from dividing work across specialized teams with written interface
  contracts, a shared blackboard, review gates, and multi-provider model routing.
license: GPL-3.0-only
---

# `Building-Blocks-MCP` Swarm Orchestration Skill

Use the `Building-Blocks-MCP` server to break a complex request into a coordinated 3-tier swarm:

- **Orchestrator (Tier 1)** — Plans topology, defines cross-team interface contracts, monitors the blackboard, resolves escalations, and runs the final integration gate. Defaults to `host` (`inherit`).
- **Team Leads (Tier 2)** — Own one department, decompose work into single-pass specialist tasks, review deliverables, and hand off clean team packages. Default to `host`.
- **Specialists (Tier 3)** — Execute narrow, self-contained tasks against strict JSON envelopes on user-specified model(s).

---

## When to Use

Activate this skill when:
- A task spans **multiple distinct disciplines** (e.g., 3D character production, full-stack software, deep research report, long-form fiction, analytics pipeline, marketing campaign, game design).
- The user wants **tiered or mixed-provider models** (strong host/lead models planning and reviewing; faster, cheaper, specialized, or local models executing).
- The user asks for **explicit contracts, review gates, audit trails, or budget caps** across parallel subagents.
- The user explicitly asks to use `Building-Blocks-MCP` or a swarm MCP.

Do **not** spin up a full swarm for trivial single-file edits, quick questions, or 1–2 step tasks.

---

## Prerequisites & Safety Rules

1. Confirm the `Building-Blocks-MCP` server tools (`swarm_init`, `swarm_plan`, etc.) are available.
2. **Never pass raw API keys** in tool calls, prompts, or blackboard entries. Always pass the environment variable **name** in `api_key_env` (e.g., `"ANTHROPIC_API_KEY"`, `"OPENAI_API_KEY"`, `"GOOGLE_API_KEY"`).
3. If the user has not specified a specialist model yet, inspect `swarm_list_models` first; if none is configured, ask the user before calling `swarm_init` (or run the `swarm_start` prompt).
4. For confidential/local-only data, set `privacy: { default_private: true }` or `task.private: true` and ensure at least one `"private"`-tagged model is registered.
5. Share the `data_disclosure` returned by `swarm_init` with the user whenever external providers will receive project content.

---

## Standard Orchestration Workflow

Follow this sequence strictly:

### 1. Initialize (`swarm_init`)
Call `swarm_init` with either the shorthand `specialist_model` or a full `models` + `model_bindings` registry:

```json
{
  "request": "<user goal>",
  "specialist_model": { "provider": "anthropic", "model": "<model-id>", "api_key_env": "ANTHROPIC_API_KEY" },
  "complexity": "auto"
}
```

Or with multi-provider routing (`static` or `assisted` mode):
- `static` (default): bindings decide; precedence is `task > role > team > profile model_hint > tier > global`.
- `assisted`: supply `model_pool` and `budgets.cost_ceiling`; the orchestrator may set `lead_model` and specialist `model` inside `SwarmPlan`, and the server validates pool membership and budget.

**If `swarm_init` returns validation errors**: fix all listed items together (the server reports all 7 checklist checks at once) and retry. For offline planning without configured env vars, pass `skip_validation_pings: true`.

### 2. Handle Classification & Unknown Domains
- If `classification.requires_meta_prompt` is `false`: start from `suggested_plan`.
- If `classification.requires_meta_prompt` is `true`: follow the returned `meta_prompt` to design a real-world departmental `RoleProfile` (no generic "Team 1 / Team 2"), register it via `swarm_register_profile`, and then build your `SwarmPlan`.

### 3. Tailor & Lock the Plan (`swarm_plan`)
Before submitting, adapt `suggested_plan` to the exact brief:
- **Drop** optional teams the brief does not need (e.g., `rigging` if no animation is requested).
- **Split** broad teams when a brief demands separate pipelines (e.g., `clothing` → `armor_plates` + `undergarments_cloth`).
- **Merge** teams only for small (`S`) briefs or tight `max_teams` limits.
- **Add** specialist roles or teams for unique requirements (e.g., `weathering_wear_specialist` for battle-worn assets).
- **Ensure adequate staffing**: verify `team_count` and total specialists meet the profile's `min_staffing` floor for the complexity level (or pass `strict_staffing: true` to enforce it).
- **Write clear interface contracts** (units, naming, formats, required fields) and a shared `style_guide` so mixed-provider outputs fit together.

### 4. Spawn Teams (`swarm_spawn_team`)
Call `swarm_spawn_team({ swarm_id })` (omit `team_id` to spawn all planned teams, or pass a specific `team_id` to spawn in phases). Review the resolved model alias for each lead and specialist.

### 5. Dispatch Specialist Tasks (`swarm_dispatch`)
- Keep every specialist task **narrow, explicit, and completable in one pass**: one objective, concrete `inputs`, strict `output_spec`, and verifiable `acceptance` criteria.
- Use `depends_on` for tasks that must wait until upstream task IDs are `accepted`.
- Use `task.model` only for targeted one-off overrides; use `swarm_set_binding` for mid-run rebinding of future tasks.
- Use `execute: false` if you only want the server to enqueue the task and assemble the layered prompt without invoking the provider adapter.
- Use `task.optional: true` on nice-to-have work so the 95% budget guardrail automatically freezes it while preserving required deliverables.

### 6. Coordinate via Contracts & Messaging
- **Messaging (`swarm_message`)** is mechanically enforced:
  - Specialists can message **only** their own lead (`"lead"` or `"{team_id}_lead"`).
  - Leads can message their specialists, `"orchestrator"`, and **only** other leads linked by an interface contract.
- **Contract changes (`swarm_contract_update`)**:
  - Owning lead calls `action: "propose"` with `reason` and `changes`.
  - Orchestrator calls `action: "approve"` or `"reject"`. Approved changes bump the contract version and record notified teams.

### 7. Review & Revise (`swarm_review`)
- Check contract compliance first, quality second, polish last.
- Call `swarm_review` with `verdict: "accept" | "revise" | "reject"` and concrete, actionable `feedback` deltas (e.g., *"Shoulder pauldron overlaps collar by ~2cm; shift up"*).
- Pass `auto_redispatch: true` on `revise` to immediately re-run the specialist with your feedback.
- On `accept`, dependent tasks in `pending_deps` automatically move to `queued`.
- After `max_review_rounds`, the task escalates—reassign to another specialist or handle it at the lead tier, and record it in `known_issues`.
- **Inspect `produced_by.degraded_review`**: if a review or lead call fell back to a lower-cost-tier model, double-check that output before accepting.

### 8. Integrate & Deliver (`swarm_merge`)
- Read `swarm_status` and `swarm://{id}/blackboard` to confirm all required teams have accepted deliverables and no critical blockers remain.
- Call `swarm_merge` with a concise `summary` and explicit `gate_results` (any gate marked `requires_human: true` should be confirmed with the user before final release).
- Present the integrated output from `swarm://{id}/final`, noting any open `known_issues`, fallbacks taken, and token/cost usage.
- If a run must stop early, call `swarm_terminate` to preserve partial results.

---

## Quick Reference

### Tools (15)
- **Lifecycle**: `swarm_init`, `swarm_plan`, `swarm_spawn_team`, `swarm_dispatch`, `swarm_review`, `swarm_merge`, `swarm_terminate`
- **Coordination & Status**: `swarm_status`, `swarm_message`, `swarm_contract_update`
- **Profiles**: `swarm_list_profiles`, `swarm_register_profile`
- **Models & Routing**: `swarm_list_models`, `swarm_register_model`, `swarm_set_binding`

### Resources (12)
- `swarm://profiles` — All built-in (7) and custom role profiles
- `swarm://examples/medieval_knight` — Worked example `SwarmPlan`
- `swarm://{id}/plan`, `swarm://{id}/blackboard`, `swarm://{id}/contracts`, `swarm://{id}/style_guide`, `swarm://{id}/decisions`, `swarm://{id}/issues`
- `swarm://{id}/teams/{team}/state`, `swarm://{id}/teams/{team}/deliverable`
- `swarm://{id}/final`, `swarm://{id}/log`

### Built-In Profiles (7)
`3d_character`, `software_project`, `research_report`, `creative_writing`, `data_analysis`, `marketing_campaign`, `game_design` (plus `custom` via meta-prompt).

### Prompts (3)
- `swarm_start` — Guided intake before `swarm_init`
- `swarm_review_all` — Final quality-gate checklist before `swarm_merge`
- `swarm_postmortem` — Run summary, fallbacks, and token/cost breakdown by tier

---

## Recovering from Common Issues

- **`output_malformed`**: The pipeline already strips fences and repairs once automatically. If it still fails, narrow the task, add a stricter `prompt_adapters[alias].append_system`, or configure a fallback alias.
- **`blocked` specialist**: Read `envelope.needs`, supply the missing contract/input, and re-dispatch.
- **Budget warning (80%) / freeze (95%)**: Stop dispatching `optional: true` tasks, reduce revision rounds, or raise limits on the next run.
- **Client lacks MCP sampling**: Provide `host_model_fallback`, bind `orchestrator`/`team_lead` to a registered alias, or execute orchestration/lead decisions directly as the host agent while routing specialists through `swarm_dispatch`.
