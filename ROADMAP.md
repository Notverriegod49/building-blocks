# Roadmap

The goal is a swarm engine whose agents can do real work, prove that it works, and run cheaply enough to use every day.

**Last updated:** 2026-12-21. Released changes are in the [changelog](CHANGELOG.md).

| Status | Meaning |
|---|---|
| ✅ Done | Merged to `main` |
| 🔨 In progress | Being built now |
| ⏭️ Next | Planned for the current phase |
| 🗓️ Later | Agreed direction, not scheduled |

## Where things stand

| Phase | Outcome | Status |
|---|---|---|
| [0. Hygiene](#phase-0-hygiene) | Runs explain their failures and save their progress | ✅ Built, not yet tested on real providers |
| [1. Execution](#phase-1-execution) | Specialists can read, write, build and test | 🔨 Core done, isolation and merging later |
| [2. Verification and trust](#phase-2-verification-and-trust) | Gates rest on evidence, not a model's claim | 🔨 Current phase |
| [Security hardening](#security-hardening) | Safe defaults when content is untrusted | ✅ First round done, threat model later |
| [Efficiency](#efficiency) | Less context, fewer tokens, fewer disk writes | 🔨 First set done |
| [3. Adaptive orchestration](#phase-3-adaptive-orchestration) | Swarms replan and recover | 🗓️ Later |
| [4. Durable, remote platform](#phase-4-durable-remote-platform) | A team can run it as a service | 🗓️ Later |
| [5. Observability and evaluation](#phase-5-observability-and-evaluation) | Benchmarks show what helps | 🗓️ Later, first benchmark sooner |
| [6. Ecosystem](#phase-6-ecosystem) | Flagship profiles, SDK, interop | 🗓️ Later |

## Order of work

1. **Security hardening.** Fixes ship before features that widen what agents can do.
2. **Low-risk efficiency changes** and a repeatable benchmark: summary results, compact JSON, paged logs.
3. **Safer failure handling** (2.4) and a minimum trust policy (2.1).
4. **Independent review** (2.2) ✅. Opt-in batching and a planted-defect comparison are implemented. Live quality evaluation remains open.
5. **Authenticated approvals and identity** (2.3).
6. **Incremental checkpoints** ✅. Consider reusing the change records for durable state (4.1).
7. **Isolated workspaces and merging** (1.2, 1.4), then a **code migration profile** (6.1) as the first flagship.
8. **Durable state** (4.1), then the rest of phases 3 and 4, guided by benchmark results.

## Principles

1. **Verify, don't trust.** Anything that gates delivery should rest on evidence the server produced.
2. **Fail closed, and say why.**
3. **Pass references, not payloads.**
4. **Local first.** Remote use is a separate, hardened mode.
5. **Measure it.** Efficiency claims name the metric, and orchestration features need a benchmark that shows they help.

## Phase 0: Hygiene

| Item | Status |
|---|---|
| 0.1 Spread tasks across idle specialists | ✅ |
| 0.2 `failure_reason` and `top_issues` in run results | ✅ |
| 0.3 README corrections | ✅ |
| 0.4 `swarm_validate_plan` reports every problem at once | ✅ |
| 0.5 Checkpoints on by default for autonomous runs | ✅ |
| 0.6 Opt-in smoke test for real providers | ✅ Built. It hasn't been run against a live provider yet |
| 0.7 Changelog and [compatibility policy](docs/compatibility.md) | ✅ No release tagged yet |

**Done when** an autonomous run completes on a real provider, and any failure explains itself in one field. The first half is still open.

## Phase 1: Execution

| Item | Status |
|---|---|
| 1.1 Tool runtime: scoped file access and operator-configured commands, granted per role | ✅ See the [execution guide](docs/execution.md) |
| 1.1 Git tools, and calling other MCP servers | 🗓️ |
| 1.2 A separate workspace per task, with optional container isolation | 🗓️ |
| 1.3 Full upstream deliverables by `artifact_ref` | ✅ |
| 1.3 On-disk artifact store with retention rules | 🗓️ |
| 1.4 Merge workspaces in `integration_order` and route conflicts to a resolver | 🗓️ |

**Done when** a swarm can change several modules of a small repository in parallel and produce a merged result that builds, with no copy-pasting.

Configured commands currently run with your user's permissions and are not sandboxed.

## Phase 2: Verification and trust

| Item | Status |
|---|---|
| 2.1 Command and file gates, run by the server, with stored evidence and a `trust` label | ✅ |
| 2.1 Test-suite gates with parsed results and thresholds | ⏭️ |
| 2.1 Rubric gates judged by a model, always labelled as lower trust | ⏭️ |
| 2.1 Minimum trust policy, such as "every deliverable needs an executable gate" | ✅ |
| 2.2 Enforce that a reviewer isn't the author, optionally from another model family | ✅ |
| 2.2 Helpers that compare old and new behaviour on the same inputs | ⏭️ |
| 2.3 Human approvals tied to an authenticated approver | ⏭️ |
| 2.3 Signed identity for each agent | ⏭️ |
| 2.4 Bounded repair and retry for malformed output. Disallowed actions still fail closed | ✅ |
| 2.4 Partial delivery: ship verified teams' work and mark what is missing | ✅ |
| 2.4 Gates scoped to a team, so one failed gate withholds only the work it covers | ✅ |

**Done when** no gate passes on a model's word alone if the swarm could check it, and every pass can be audited.

Until 2.3 ships, human gate decisions are whatever the calling agent reports. Don't rely on them as proof that a person approved.

## Security hardening

Findings from a review in December 2026, which used mock models and local endpoints.

| Item | Status |
|---|---|
| API keys go only to provider endpoints the operator approved | ✅ [How to approve one](README.md#approve-a-custom-provider) |
| Recognise more secret formats before text reaches a provider or a checkpoint | ✅ |
| Redaction can't corrupt a saved checkpoint | ✅ |
| Limits on schema patterns, response bodies, numeric settings and swarms kept in memory | ✅ |
| Tools can't replace built-in profiles | ✅ |
| Deliverables are marked as untrusted data in prompts | ✅ |
| Authenticated approvals | ⏭️ Phase 2.3 |
| Threat model document | 🗓️ Phase 4.4, required before remote deployment |

Redaction is a safety net and will miss some secrets. Keep them out of workspaces.

## Efficiency

Measured on a mock run with 8 teams, 46 tasks and 102 model calls. **The 10x gains are in the context returned to the calling agent and in disk writes.** We found no 10x gain in run time or model cost, because most of both is the models doing the work.

| Change | Before | After | Gain | Confidence | Status |
|---|---:|---:|---:|---|---|
| Return a summary and a link instead of the whole delivery | 43,567 tokens | 831 tokens | 52x | Measured | ✅ |
| Save only what changed in each checkpoint | 89.85 MB written | 4.15 MB | 21.6x | [Measured with compact JSON](docs/checkpoints.md) | ✅ |
| Batch up to four reviews per call | 46 review calls, 102 total | 16 review calls, 72 total | 25.2% less estimated total input | Mock benchmark, [live quality unmeasured](docs/execution.md#batched-review) | ✅ Opt-in |
| Remove whitespace from JSON sent to models | 140,383 input tokens | about 135,000 | 1.04x | Measured | ✅ |
| Page the log resource | 111,404 tokens | 1,000 to 3,000 a page | Depends on use | Estimated | ✅ |
| Provider prompt caching | 47,970 repeated tokens | Depends on the provider | Unknown | Needs a live test | ⏭️ |

These overlap, so they can't be multiplied together. The first saving applies only when the caller doesn't go on to read the full delivery.

Rules for this work:

- Results keep their current default until a major version. Summary output starts as an option.
- Checkpoints must still survive a crash at any point. Work that may already have been paid for is never silently repeated.
- Reviews always see the full deliverable and its evidence. Batching starts as an option and must catch planted defects as well as single reviews do.
- A benchmark in the repository checks tokens, calls and bytes, so gains don't quietly disappear.

## Phase 3: Adaptive orchestration

- 3.1 Change teams and tasks mid-run when the plan turns out wrong
- 3.2 Retry failed tasks with a stronger model
- 3.3 Best-of-N or voting for high-stakes tasks
- 3.4 Move queued work to idle specialists
- 3.5 Restaff stuck teams instead of only escalating
- 3.6 Reusable patterns: map-reduce, pipeline, iterate until a gate passes, debate
- 3.7 Move budget between teams mid-run
- 3.8 Cancel model calls already in flight

**Done when** these features beat the static baseline on the phase 5 benchmark, on success rate or cost per success.

## Phase 4: Durable, remote platform

- 4.1 A state store (SQLite first), with jobs and events that survive a restart
- 4.2 An opt-in remote mode with TLS, OAuth and quotas, able to call providers directly
- 4.3 A worker pool with shared rate limits, budgets and fair scheduling
- 4.4 A threat model, secrets from a vault, stronger defences against prompt injection, and audit log export

**Done when** a team can deploy it behind their own login, restart it mid-run, and lose nothing.

## Phase 5: Observability and evaluation

- 5.1 OpenTelemetry traces, real price tables, and cost by team in the viewer
- 5.2 Record and replay model calls, and compare two runs
- 5.3 A benchmark with known answers: bug fixes, small features, ports, research and data tasks
- 5.4 Regression tests for prompts and profiles

**Done when** every release ships with a benchmark report. The first small benchmark should come early, because it decides whether batched reviews and phase 3 features are worth having.

## Phase 6: Ecosystem

- 6.1 Flagship profiles: code migration first, then large refactors, security audits and incident investigation
- 6.2 Bridges to A2A and other agent protocols
- 6.3 The core engine as an embeddable library, with plugins for adapters, tools, gates and stores
- 6.4 A deliberate licence decision before the library ships
- 6.5 Cookbook, profile guide and contributor guides

## Version 1 of the platform

The package version is already past 1.0, so this milestone is called **Platform 1**. It needs phases 0 to 2, 4.1 and 4.2 complete, the benchmark running in CI, a published threat model, and an independent security review.

## Not planned

- A hosted public service
- Training or fine-tuning models
- A general workflow engine for work without agents
- Replacing the MCP client or host agent

## Open decisions

| Decision | Needed before |
|---|---|
| Who comes first: individual developers, or teams sharing a service? | Phase 4 |
| How are approvers authenticated on a local machine? | 2.3 |
| What isolates workspaces by default: git worktrees, containers or microVMs? | 1.2 |
| Is GPL-3.0 intended for the library, or should it be more permissive? | 6.3 |
| Is code migration the right first flagship? | 6.1 |
