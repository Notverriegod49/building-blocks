# Changelog

This project follows [Semantic Versioning](https://semver.org/). See the [compatibility policy](docs/compatibility.md) for what counts as a breaking change.

## Unreleased

### Added

- The viewer and the chat panel show [what every agent is doing this moment](README.md#watch-a-swarm-live): the file it reads or edits, the command it runs, or what it waits for. Before, an agent showed only its assignment until it was done.
- A **Timeline** view has a row per agent with its model calls and tool calls over time, and shows how many agents work at once. In the graph, a dot travels between agents for each new message, assignment, result and review.
- A [pilot benchmark](bench/pilot/README.md) compares one agent with a swarm on three coding tasks with hidden tests, through your own Claude Code sign-in.
- CI checks the [estimated input tokens per task](docs/communication.md#mock-measurements) of the mock benchmark. The published efficiency figures were out of date and have been measured again.
- A [stop-before-merge](skills/stop-before-merge/SKILL.md) skill makes agents check what really ran, report it and wait for the user's yes right before any merge.
- Agents are [rewarded for short messages](docs/communication.md#short-messages) with a larger allowance. Refused messages, and ones the team lead finds useless while reviewing, cost extra.
- `swarm_review_change` lets the orchestrator of a host-driven swarm [call independent reviewers](docs/execution.md#review-a-swarm-you-drive-yourself) for the combined code. They can be any model of the swarm, or the orchestrator's own subagents. `swarm_dispatch` accepts `replaces` for corrections, and the viewer shows each reviewer. Before, only autonomous runs had this review.
- The viewer and the chat panel show the [whole run](README.md#swarm-viewer): every stage, who is working now, and the combined review and final checks, with what each reviewer reads and finds. Before, the graph looked idle during those reviews.
- `swarm_watch` shows a swarm that [another process runs](README.md#watch-a-swarm-live). The stdio server also sends instructions that ask agents to let the user watch.
- `claude_code` provider: agents can [run through your installed Claude Code](README.md#use-your-claude-code-without-an-api-key) with its own sign-in instead of an API key. It works as a plain model inside the swarm's own tools and limits. Operators can allow web search with `local_agents`.
- A `code_change` profile for work on existing code, staffed with engineers who each own one part. Requests such as "refactor the parser" used to match no profile. `npm run bench:sizes` measures the [suggested staffing](README.md#how-big-should-a-swarm-be).
- `swarm_plan` accepts `swarm_id` with optional `teams` to use or resize the suggested plan. The autonomous planner can do the same with `adjust_suggested`.
- `defaults` in the server config for models, budgets and limits, so a swarm can [start with only a request](README.md#start-swarms-with-only-a-request).
- `data_disclosure` includes fallbacks, the models that profile hints pick and possible reviewers. It follows later model registrations, bindings and task overrides, with a `disclosure_changed` event.
- `BUILDING_BLOCKS_TOOLS=autonomous` lists only the 11 tools that autonomous runs need.
- Teams that split the same kind of work [share decisions and warnings](docs/communication.md#routing-and-timing), and peers in different teams see when they touch the same file.
- Leads see what the other teams own, and the code map puts a team's own files and their imports first.
- Authors' assumptions and notes reach their reviewer and the orchestrator, which now sees what each accepted task did when it judges the gates.
- `fs_write` accepts `edits`, so a specialist sends only what changes instead of the whole file.
- `accepts_files` on a configured command lets specialists [run it on chosen files](docs/execution.md), such as the tests for their own part.
- The orchestrator [sees recorded evidence](docs/execution.md#what-the-orchestrator-sees) before it delivers: the files each task wrote and the last output of each command. Planners also see the members of classes and exported objects.
- `swarm_init` returns `advice` when a single agent would probably do.

- A [swarm panel inside the chat](README.md#watch-a-swarm-live) for clients that support MCP Apps. The browser page opens only if no panel appears.

- [Live swarm view](README.md#watch-a-swarm-live). The stdio server opens the viewer in your browser when a swarm starts and shows the agents as they work. Tool results include the link as `viewer_url`. Set `BUILDING_BLOCKS_VIEWER` to `link` or `off` to change this.

- [Commands in containers](docs/execution.md#run-commands-in-a-container) with `execution.container` in the server config, using Docker or Podman. Off by default. Commands get no network, no access outside the workspace, read-only `.git` and `node_modules`, and memory, CPU and process limits.

- [Separate task workspaces](docs/execution.md#separate-task-workspaces) with `execution.isolation: "task"`. Commands run in parallel. Accepted changes merge before dependent tasks start. Conflicts return to the author. Reviewers see a bounded diff, and ignored build output stays out of the merge. Shared execution remains the default.

- Clearer agent prompts, after live agents reported contradictions. Autonomous leads no longer see tools they can't call, reviewers no longer get planning instructions, and specialists without tools can send updates.

- Planners [see the project](docs/execution.md#what-planners-see). The orchestrator gets the file list, and leads also get the declarations closest to their mandate, so they can name files and keep tasks apart.

- [Pull request output](docs/execution.md#pull-request-output) with `execution.pull_request`. A full delivery becomes a local branch with one commit per team, plus a title and a description built from the server's evidence. Nothing is pushed.

- [Verified human approvals](docs/approvals.md) for manual and autonomous delivery. Set `BUILDING_BLOCKS_APPROVERS` to require signatures.

- `params.thinking_level` for Google models.
- `scripts/live-swarm.ts`, an opt-in [live coding swarm](docs/communication.md#live-runs) with a dollar cap.
- A lead that asks for input waits for upstream teams that are still working, then plans with their accepted results.
- Optional [combined review](docs/execution.md#combined-code-review) for autonomous runs, with quote checks, a second opinion on blocking findings, bounded owner corrections and coverage in the result. Added a scripted cross-team benchmark and a separately enabled live comparison.

- [Specialist communication](docs/communication.md) with runtime intents, bounded peer digests, mid-task updates, direct questions, guarded answers and viewer counts. Host sender restrictions and the 22 MCP tools are unchanged.
- Single and batch reviews omit the assignment roster. The mock benchmark checks input growth at 400 tasks and measures stale imports with communication on and off.

- Runnable old and new behaviour comparison in `docs/examples/compare`.

- Rubric gates with per-criterion judgments, model or host attribution and runtime scoring.

- Command gates can require fresh JUnit XML or JSON test counts and enforce thresholds.

- Autonomous `limits.review_batch_size` (1 to 4), with per-task review evidence, context checks and single-review fallback. The efficiency benchmark compares both modes.
- Author checks across task versions, review provenance in status and optional `review_policy: "different_family"` for autonomous reviews. Manual reviewer identities are caller assertions.
- Optional gate `teams` for partial delivery. Failed or unverified scoped gates exclude covered teams and downstream work.
- Optional `minimum_gate_trust` for planning, delivery and resume. Resuming needs the same policy again.
- Optional `partial_delivery` with verified artifacts, per-team exclusions and a resumable pause at the integration round limit.
- Up to two guarded corrections per autonomous decision, with checkpointed attempts and retry events. Requests for tools, permissions, budgets or another team's specialists stop the run immediately.

### Efficiency

- A small change gets one reviewer from `swarm_review_change` that covers everything, instead of five. Security-sensitive code also gets a separate security reviewer. In larger changes, a confirmed defect that another reviewer also reports isn't checked again. See [how many reviewers](docs/execution.md#review-a-swarm-you-drive-yourself).
- Small autonomous jobs for a team of one skip the lead's planning call, and the specialist starts with the files the request names. The lead still reviews the work. In three live runs each way, a small fix took 5 calls instead of 6, with 20% fewer input and 30% fewer output tokens.
- Contracts between teams take one line per artifact in the prompts of specialists and reviewing leads, instead of JSON for every pair of teams.
- Specialists get the answer format once, as a schema.

- Shorter prompts in autonomous runs. Planners no longer get the full plan schema next to a suggested plan, and leads get their roster, mandate and scope once instead of twice.
- Accepted work that a task depends on is in its prompt once instead of twice. Leads name the upstream results each task needs, so other specialists don't pay for them. Without names, everyone gets short previews.
- A small step that has to come first, such as a shared helper, is planned as a task and not as a separate team. In six live plans for one migration, the old wording gave five teams each time and the new one a single team.
- A specialist can send a last message or peer update together with its report. Before, that cost another model call.
- Leads know which commands the server runs as gate checks, so they don't add a task only to run them.
- A lead whose inputs all come from unfinished teams isn't asked to plan before they arrive. In a live comparison, 10 of 22 lead calls only answered that they needed input.

- Checkpoints of large active runs now append only what changed, to the same file. Every save still reaches the disk before the run continues. Older server versions can't read a checkpoint copied mid-run. See [checkpoint storage](docs/checkpoints.md).
- Specialists take fewer steps. A task starts with the contents of the files its lead lists in `files`, up to 24,000 characters, and specialists are asked to check their work in the same step as their last change. The only task in a run gets no instructions for talking to peers, and what a specialist announced it would do is dropped once its task has finished. Its decisions, warnings and interface changes stay visible.
- Anthropic models read the conversation of a tool loop from the prompt cache instead of paying the full price again at every step. Usage shows `cached_input_tokens` for every provider that reports them, and `budgets.cost_units` accepts a `cached_in` rate.

- On Windows, a save no longer fails because another program, such as the viewer, briefly has the checkpoint open.

- Added optional summary results for foreground autonomous runs, merges and termination, with links to available deliveries. Added `swarm_log` for filtered event pages.
- Compacted model context JSON and checkpoint files. Existing checkpoints remain readable. Added a mock benchmark via `npm run bench:efficiency`.

### Changed

- The live page updates up to four times a second instead of once, and gets only what changed. In a synthetic 400-agent swarm an update shrank from 1.4 MB to about 20 KB. The page changes in place, lists the newest 150 activities until you ask for more, and puts specialists side by side in the graph.
- `swarm_review_change` without `passes` gives a small change one reviewer instead of five. Name all four `passes` for the old behaviour.
- Messages between agents can have 2,000 characters instead of 512, and peers see them whole instead of a 200-character preview. Answers to questions can have 500 tokens instead of 100. Messages that aren't readable English text are refused. Each arrives as one line with a short ID. In a mock run with 400 tasks, messaging costs 27% less input.
- `swarm_dispatch` and `swarm_review` results are shorter. They leave out the specialist's prompt and the unparsed copy of its answer, and accepting work no longer sends it back. The checkpoint keeps everything.
- Delivery lists the minor findings and coverage gaps of a review by `swarm_review_change` under `known_issues`. A gate that passed only because no serious issue is open now says that nobody checked it.
- **Smaller swarms by default.** Small and medium software projects leave out departments the request doesn't mention, and their staffing floors are lower. A team no longer expects work from a team that isn't in the plan. Planners and leads are asked for the fewest teams and tasks that fit. Set `complexity`, `staffing` or `must_include_teams` for more.
- Requests to change existing code now use `code_change` instead of `software_project`. Set `profile_hint` to keep the old choice. An `S` or `M` change by one team skips the planning call when nothing needs deciding.
- Tool results are compact JSON without indentation. A `swarm_init` result with a software plan fell from about 3,980 to 2,750 estimated tokens.
- Token counts for Anthropic models include cached tokens. Budgets reserve the 25% surcharge for storing a prompt.
- Teams in autonomous runs grow. A lead can split its work at least eight ways, and specialists join when more tasks can run at once than the team has people, up to `limits.max_specialists_per_team`. Set `staffing.target_specialists` to keep the number fixed. Before, a lead with one engineer could plan only two tasks, which ran one after the other.
- Reviewers see [the code that changed](docs/execution.md#what-reviewers-see) in shared workspaces too, up to 16,000 characters per task. Before, they saw file names, sizes and hashes, and had to trust the author's summary. The limit for separate task workspaces rises from 8,000.
- Leads see which commands their specialists can run.
- Autonomous leads review up to four ready tasks per call. Set `limits.review_batch_size` to 1 for single reviews.
- Large swarms spend much less time saving. A mock run with 400 tasks took 15 seconds instead of 23.
- The model alias `host` is reserved for the connected app's own model.
- Tool definitions are about 20% smaller. Calls are checked as before.
- Autonomous runs with only `specialist_model` use it for the planner and leads when the client can't run model calls. They used to fail there.
- Keep the latest 128 eligible finished swarms per coordinator. Evicted runs without checkpoints lose their detailed history. Save a checkpoint for later access.
- **Migration.** Check the [numeric ceilings and schema pattern requirements](README.md#limits-and-retention) before initialization or recovery. Rewrite patterns unsupported by RE2JS and use custom profile IDs for tool registration.

### Security

- Redact checkpoint strings and keys before JSON encoding, recognize additional credential formats and redact before clipping output.
- Enforce the 10 MiB HTTP response cap while reading success and error bodies. Bound schema regex matching with RE2JS and prevent tool overrides of built-in profiles.
- Mark review, integration and dependency content as untrusted data in prompts.

- Bound provider credentials to approved origins, blocked unapproved internal keyless destinations and disabled provider redirects. Tool calls and edited checkpoints could previously direct server environment values to arbitrary endpoints.
- **Migration.** If a tool supplies a custom `base_url` and `api_key_env`, [approve the pair](README.md#approve-a-custom-provider) in the operator config under `models` or `credentials` and restart before registering or resuming. Use HTTPS except on loopback.

## 1.1.0 (unreleased)

### Added

- Optional [workspaces and tools](docs/execution.md) for specialists: scoped file access and operator-configured commands. Off by default, and authorized again on `swarm_resume`.
- Executable gates. A gate with a `check` is decided by a command or file check that the server runs.
- `trust` and `evidence` on gate results, showing what each result rests on.
- Truncated upstream deliverables carry an `artifact_ref`. Tool-capable specialists can read the full text, and `swarm://{id}/artifacts/{ref}` serves it to clients.
- `swarm_validate_plan` checks a plan without installing it and reports every problem at once.
- `failure_reason`, `top_issues` and `checkpoint_path` in autonomous results. `swarm_status` also reports the reason and checkpoint name, and `swarm_job_status` reports a short summary without model text.
- `npm run smoke` and a manual **Provider smoke** workflow run one capped autonomous mission per configured provider.
- A changelog and a compatibility policy.

### Changed

- **New autonomous runs now write a checkpoint by default**, named `auto-<time>-<id>.json`. Pass `checkpoint: false` to opt out. The server never deletes these files.
- Plan errors name the field path, and `integration_order` errors list the missing, unknown and repeated teams.
- The version reported over MCP comes from `package.json`.

### Fixed

- Models without enforced schemas now get the schema in the prompt. This covers `prompt_only`, the default for `openai_compatible`, and `json_mode`. They had to guess the fields of each decision and could use up their attempts.
- `reference_material` now reaches planners, leads, and the specialists and reviewers of tasks that name its items. It was stored and never used.
- Leads and reviewers are told that a deliverable is always a JSON object. A lead could ask for a bare array, which specialists could never return.
- Autonomous runs led by Gemini. It rejected the plan schema, returned open objects such as deliverables empty, and left out fields that only one action needs.
- A submitted plan that leaves out or weakens a required gate gets the original back instead of failing the run. Explicitly refusing required human approval still ends it.
- Tool use with Gemini 3 and later. The adapter now returns thought signatures, without which Google refused the second turn.
- Combined review keeps different findings on the same line.
- Combined review asks for more after a full answer instead of losing findings past the eighth, corrects a miscounted line when its quote is unique, and shows reviewers the declarations and types their code uses from other teams.
- Models can now call a task's own tools when the task also needs structured output. The submit tool used to be forced, so other tools were never reachable.
- A checkpoint that can no longer be saved fails the task instead of stopping the server process.
- `swarm_resume` refuses to replace a swarm with an autonomous run in progress, and a rejected resume no longer stops an open swarm from saving.
- Gemini tool calls keep unique IDs across turns, and results for parallel calls are sent together for Gemini and Anthropic.
- When a team lead dispatched more tasks than matching specialists, every extra task went to the first specialist. Extra tasks now go to the least-loaded match.
- The README no longer says there is no worker isolation. The HTTP gateway runs each session in its own process.

## 1.0.0

Everything before the changelog started: lifecycle tools, the autonomous runtime, checkpoints, background jobs and the loopback HTTP gateway.
