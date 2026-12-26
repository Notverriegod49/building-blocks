# Roadmap

Building blocks is an MCP server that lets hundreds of agents work together efficiently and produce code that is ready for a pull request.

**Last updated:** 2026-12-25. Released changes are in the [changelog](CHANGELOG.md).

| Status | Meaning |
|---|---|
| ✅ Done | Merged to `main` |
| 🔨 In progress | Being built now |
| ⏭️ Next | Planned for the current phase |
| 🗓️ Later | Agreed direction, not scheduled |

## Direction

Adding agents only helps if they don't drown in each other's messages and their work fits together. The project has three parts:

1. **[Communication](#communication-at-scale).** Agents tell each other what matters as they work, in as few tokens as possible.
2. **[Review](#review-to-pr-ready-code).** Reviewers check each task, then each team's work, then the whole change, so the result reads as if one careful team wrote it.
3. **Proof.** Tests and other checks run by the server back up every claim. This is [Phase 2](#phase-2-verification-and-trust).

Code comes first. The other built-in profiles stay, but new work is judged by what it does for a large coding swarm.

## Where things stand

| Phase | Outcome | Status |
|---|---|---|
| [0. Hygiene](#phase-0-hygiene) | Runs explain their failures and save their progress | ✅ Built. Live runs on one provider so far |
| [1. Execution](#phase-1-execution) | Specialists can read, write, build and test | 🔨 Task copies, merging and containers available. Git tools, other MCP servers and an artifact store remain open |
| [2. Verification and trust](#phase-2-verification-and-trust) | Gates rest on evidence, not a model's claim | 🔨 Current phase |
| [Communication](#communication-at-scale) | Hundreds of agents share context cheaply | C1–C5 implemented, mock tested |
| [Review](#review-to-pr-ready-code) | The whole change is consistent and ready for a PR | Combined review mock tested. A delivery can become a branch and PR description. |
| [Security hardening](#security-hardening) | Safe defaults when content is untrusted | ✅ First round done, threat model later |
| [Efficiency](#efficiency) | Less context, fewer tokens, fewer disk writes | 🔨 First set done |
| [3. Adaptive orchestration](#phase-3-adaptive-orchestration) | Swarms replan and recover | 🗓️ Later |
| [4. Durable, remote platform](#phase-4-durable-remote-platform) | A team can run it as a service | 🗓️ Later |
| [5. Observability and evaluation](#phase-5-observability-and-evaluation) | Benchmarks show what helps | 🗓️ Later, first benchmark sooner |
| [6. Ecosystem](#phase-6-ecosystem) | Flagship profiles, SDK, interop | 🗓️ Later |

## Order of work

Done: security hardening, the first efficiency changes, safer failure handling, independent review and incremental checkpoints.

1. **Cheaper context and proactive communication** (C1 to C5), with the benchmark that measures both.
2. **Container isolation** (1.2). Available, along with task copies and acceptance-time merging.
3. **Measure review quality** (R6) with live models on planted defects.
4. **PR-ready output** (R5) and [verified approvals](docs/approvals.md) (2.3). Both are available.
5. **A code migration profile** (6.1) as the first flagship.
6. **Durable state** (4.1), then the rest of phases 3 and 4, guided by benchmark results.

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
| 0.6 Opt-in smoke test for real providers | ✅ Built. Google has been tried live through the review and swarm scripts |
| 0.7 Changelog and [compatibility policy](docs/compatibility.md) | ✅ No release tagged yet |

**Done when** an autonomous run completes on a real provider, and any failure explains itself in one field. The first half is met on Google only.

## Phase 1: Execution

| Item | Status |
|---|---|
| 1.1 Tool runtime: scoped file access and operator-configured commands, granted per role | ✅ See the [execution guide](docs/execution.md) |
| 1.1 Git tools for specialists, and calling other MCP servers | 🗓️ |
| 1.2 [Separate task workspaces](docs/execution.md#separate-task-workspaces) | ✅ Opt in |
| 1.2 [Commands in containers](docs/execution.md#run-commands-in-a-container), with Docker or Podman | ✅ Opt in. Tested on Linux |
| 1.3 Full upstream deliverables by `artifact_ref` | ✅ |
| 1.3 On-disk artifact store with retention rules | 🗓️ |
| 1.4 Merge before acceptance and return conflicts to the author | ✅ |

**Done when** a swarm can change several modules of a small repository in parallel and produce a merged result that builds, with no copy-pasting. [Small live runs](docs/communication.md#live-runs) merged two agents' edits to one file, and changes to three files by two teams. Larger repositories are untested live.

Without a container, configured commands run with your user's permissions and are not sandboxed.

## Phase 2: Verification and trust

| Item | Status |
|---|---|
| 2.1 Command and file gates, run by the server, with stored evidence and a `trust` label | ✅ |
| 2.1 Test-suite gates with parsed results and thresholds | ✅ |
| 2.1 Rubric gates judged by a model, always labelled as lower trust | ✅ |
| 2.1 Minimum trust policy, such as "every deliverable needs an executable gate" | ✅ |
| 2.2 Enforce that a reviewer isn't the author, optionally from another model family | ✅ |
| 2.2 Helpers that compare old and new behaviour on the same inputs | ✅ |
| 2.3 [Human approvals tied to an authenticated approver](docs/approvals.md) | ✅ |
| 2.3 Signed identity for each agent | ⏭️ |
| 2.4 Bounded repair and retry for malformed output. Disallowed actions still fail closed | ✅ |
| 2.4 Partial delivery: ship verified teams' work and mark what is missing | ✅ |
| 2.4 Gates scoped to a team, so one failed gate withholds only the work it covers | ✅ |

**Done when** no gate passes on a model's word alone if the swarm could check it, and every pass can be audited.

Configure [trusted approver keys](docs/approvals.md) to require signatures. Without keys the caller supplies the decision.

## Communication at scale

Baseline from the mock benchmark with 8 teams, one task per specialist and single reviews. Tokens are estimated as characters divided by four.

| Specialists | Input tokens | Per task | Server time | Messages between agents |
|---:|---:|---:|---:|---:|
| 46 | 134,623 | 2,927 | 0.8 s | 8 |
| 200 | 649,534 | 3,248 | 8.0 s | 8 |
| 400 | 1,628,584 | 4,071 | 23.4 s | 8 |

[Mock results and limits](docs/communication.md) for C1–C5. With single reviews, input per task is 3,462 at 46 and 2,669 at 400. It was 2,726 and 2,329 before leads and specialists [got more of the accepted work they build on](docs/communication.md#mock-measurements). In a separate scripted interface-change run, enabling updates reduced stale imports from 38 to zero and 392 to zero. This verifies delivery to later tasks. In [three small live runs](docs/communication.md#live-runs), a real model announced an interface change unprompted and the affected agents received it. Larger live swarms remain unmeasured. A running specialist can receive updates only between tool turns. Checkpoint overhead remains open.

| Item | Status |
|---|---|
| C1 Send each role only the context its current decision needs. Planners [see the project's files](docs/execution.md#what-planners-see) | Mock tested |
| C2 Agents announce what they are working on, and share decisions, interface changes and warnings as they happen | Mock tested. Interface changes seen in three small live runs. |
| C3 The server delivers each update to the agents it affects, including agents in the middle of a task | Mock tested |
| C4 Specialists ask each other questions directly, across teams that share a contract | Mock tested |
| C5 Send one short digest with references instead of many full messages, and let agents read more when they need it | Mock tested |
| C6 Sub-leads for large teams, and server overhead that grows in line with the work | ⏭️ |
| C7 Connect outside agents through the [A2A protocol](https://a2a-protocol.org/) | 🗓️ Optional |

Agents should speak up before a problem spreads, not wait to be asked. To keep that useful with hundreds of agents:

- Updates go only to agents whose work they affect. Nothing goes to everyone by default.
- Every agent has a message limit, and every inbox has a size limit. Questions have a deadline and can't start endless back-and-forth.
- Messages are untrusted data. They can't change permissions, gates, budgets or review results.
- Private work stays private. Its messages never reach a model that isn't allowed to see it.
- The benchmark reports what communication costs and what it prevents.

**Done when** a 400-agent run uses no more than 10% more input tokens per task than a 46-agent run, agents can settle a cross-team question without a lead relaying it, and an interface change reaches everyone it affects before they finish work based on the old version.

## Review to PR-ready code

Autonomous runs and orchestrators that drive a swarm themselves can [review accepted work together](docs/execution.md#combined-code-review), with any model as reviewer. Every file is covered up to a documented limit, and gaps are reported. The mock benchmark tests the harness only.

| Item | Status |
|---|---|
| R1 Review each task, with a reviewer who isn't the author | ✅ |
| R2 Review each team's combined work for consistent naming, patterns, error handling and duplicated code | Mock tested |
| R3 Review the whole change with separate passes for correctness, security, tests and consistency | Mock tested |
| R4 Record each finding with its file, line, severity and evidence, confirm it, send it to the author and check the fix | Mock tested |
| R5 [Produce a branch with clean commits, a PR description and the evidence behind it](docs/execution.md#pull-request-output) | ✅ Opt in. You push it |
| R6 A benchmark of planted defects, including ones that only show up across teams | Two live runs each found all 17 planted defects in a [14-file fixture](docs/execution.md#call-budget-and-mock-measurements). Larger changes and subtler defects unmeasured. |

Reviewers get the repository's own conventions and the relevant contracts. A clean review never replaces a passing build and test run.

**Done when** a swarm turns one request into a PR that builds, passes its tests and has no open blocking findings, and the benchmark shows how many planted defects reviewers miss.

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
| Authenticated approvals | ✅ Phase 2.3 |
| Threat model document | 🗓️ Phase 4.4, required before remote deployment |

Redaction is a safety net and will miss some secrets. Keep them out of workspaces.

## Efficiency

Measured on a mock run with 8 teams, 46 tasks and 102 model calls, or 72 with batched reviews. The first three rows and the staffing row were measured again on 2026-12-25, except the earlier checkpoint size and staffing calls. **The 10x gains are in the context returned to the calling agent and in disk writes.** We found no 10x gain in run time or model cost, because most of both is the models doing the work.

| Change | Before | After | Gain | Confidence | Status |
|---|---:|---:|---:|---|---|
| Return a summary and a link instead of the whole delivery | 27,004 tokens | 706 tokens | 38x | Measured | ✅ |
| Save only what changed in each checkpoint | 89.85 MB written | 4.94 MB | 18x | [Measured with compact JSON](docs/checkpoints.md) | ✅ |
| Batch up to four reviews per call | 46 review calls, 102 total | 16 review calls, 72 total | 12.6% less estimated total input, 18.7% at 400 tasks | Mock benchmark, [small live check](docs/execution.md#live-check) | ✅ Default |
| Remove whitespace from JSON sent to models | 140,383 input tokens | about 135,000 | 1.04x | Measured | ✅ |
| Page the log resource | 111,404 tokens | 1,000 to 3,000 a page | Depends on use | Estimated | ✅ |
| [Staff the work, not the org chart](README.md#how-big-should-a-swarm-be) | 60 calls for a typo, 60 for a 60-file migration | 3 calls, 13 calls | 20x, 4.6x | Mock benchmark | ✅ |
| Provider prompt caching | 47,970 repeated tokens | Depends on the provider | Unknown | Needs a live test | ⏭️ |

These overlap, so they can't be multiplied together. The first saving applies only when the caller doesn't go on to read the full delivery.

Rules for this work:

- Results keep their current default until a major version. Summary output starts as an option.
- Checkpoints must still survive a crash at any point. Work that may already have been paid for is never silently repeated.
- Reviews always see the full deliverable and its evidence. Batching must catch planted defects as well as single reviews do.
- A benchmark in the repository checks tokens, calls and bytes, so gains don't quietly disappear. CI fails when input per task moves more than 3% from the published figure at 46 or 100 tasks. The 400-task check is run by hand.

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
- 5.3 A benchmark with known answers: bug fixes, small features, ports, research and data tasks. A [pilot](bench/pilot/README.md) compares one agent with a swarm on three coding tasks. No live results yet.
- 5.4 Regression tests for prompts and profiles

**Done when** every release ships with a benchmark report. The first small benchmark should come early, because it decides whether batched reviews and phase 3 features are worth having.

## Phase 6: Ecosystem

- 6.1 Flagship profiles: code migration first, then large refactors, security audits and incident investigation
- 6.2 Bridges to agent protocols other than A2A, which is now [C7](#communication-at-scale)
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
| How are approvers authenticated on a local machine? | [Signed decisions](docs/approvals.md) |
| Is GPL-3.0 intended for the library, or should it be more permissive? | 6.3 |
| Is code migration the right first flagship? | 6.1 |
