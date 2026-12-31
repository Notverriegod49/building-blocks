# Swarm viewer

Open [index.html](index.html) directly in Edge or Chrome. The self-contained viewer runs locally and starts with a looping, fictional XL Kira production demo covering 10 leads and 40 specialists under one orchestrator. Use the run menu to switch to the smaller demo. All demo assignments and messages are illustrative; the **Run** view labels them as simulated and records no tier calls for them.

### Watch live

The stdio MCP server serves this page with its own swarms and opens it when one starts. See [Watch a swarm live](../README.md#watch-a-swarm-live) for settings and security notes. In this mode there are no demos. The run menu lists the server's swarms, and updates arrive up to four times a second. After the first record, the page gets only what changed. A hidden tab catches up when you return to it. **Open run** still opens a checkpoint file. Pick a swarm from the menu to go back.

The page gets assignments, states, messages, calls, reviews and gates. The fields that hold prompts, reference texts and deliverables stay in the server. Text that agents quote in messages or reviews is shown.

### In the chat

`panel.html` is the smaller view that chat clients with MCP Apps support show inside a conversation. It can't connect to anything itself. It asks the chat client to read `swarm://{id}/live/{since}` from the MCP server. Its source is `panel.js` and `panel.css`.

### Follow a run

The viewer reads finished checkpoints and the change records of a live run. See [checkpoint storage](../docs/checkpoints.md).

1. Include `"checkpoint_path": "kira.json"` in the Building Blocks MCP `swarm_init` arguments. Relative paths resolve inside the server working directory's `.building-blocks-checkpoints` folder or `BUILDING_BLOCKS_CHECKPOINT_DIR`.
2. Click **Open run** and select the JSON file. **Following** checks for changes every 1.5 seconds. Browsers without the File System Access picker load a **Snapshot**. Reopen the file to refresh a snapshot.
3. The viewer sees only saved coordinator state. A provider call may finish between checkpoint writes. Inherited host models appear as host when their identities are unavailable. Protect checkpoints as project data.

### Views

The strip above every view shows the stages of the run and the work going on now, taken from model calls without a result, running tasks and running checks. A checkpoint file that hasn't changed for 30 minutes counts as not running.

**Work** shows the project brief, team mandates and current or last recorded specialist assignments. Counts represent specialists, not tasks. Choose a team heading to focus its nodes, or use **Graph** for the full hierarchy. Large checkpoints open in Work view by default. The XL simulation changes a task state every six seconds and cycles approved assignments into another pass.

**Graph** is the hierarchy canvas. Its last column has the task reviews, one node for each pass of the combined review, and the final checks. Purple lines lead to the work being read now, and red lines to work with a problem to fix. Select a review node for its files and findings. Drag nodes to rearrange them, drag the background to pan, and scroll to zoom. Click the agent count to find a team, agent, model or provider. Select a node for its tasks, recorded model calls and activity. Select an activity row to pause updates and trace its direction. Resume with Play. Pausing affects the viewer only. Fit frames the graph and Reset restores the original positions.

**Timeline** has a row per agent, with its model calls as bars and its reads, edits and commands on top. The area above the rows shows how many agents were in a model call at once. Choose the last minute, the last five minutes or the whole run, and **Working only** to hide everyone else in a large swarm. Point at a mark for details, or click a row to select the agent and see its latest steps. It reads `events`, `call_logs` and `tool_log`, so older checkpoints without them show nothing.

In every view, a working agent shows its current step. That comes from the running server and is never saved, so a checkpoint file shows the last finished step instead.

**Run** is the observability dashboard, backed only by recorded checkpoint fields:

- **Run state** — phase, profile, checkpoint schema version, and a census of task, team and agent lifecycle states: planned, spawned, idle, queued, waiting on deps, executing, in review, revision requested, done, blocked, failed, rejected, budget frozen.
- **Model calls by tier** — execution means a recorded provider call (`call_logs` with a `tier`). A configured lead or orchestrator model is shown as configuration only; it does not imply the tier ran. The simulated demos record no calls.
- **Budget & usage** — the persisted `budget_snapshot` (schema v2) or the `final.usage` snapshot captured at merge, plus totals derived from recorded call logs for older checkpoints. Estimated usage is labelled. Nothing is projected or invented.
- **Messages & delivery** — channel counts and the only delivery evidence the runtime records: recipient consumption (`consumed_by` / `consumed_at`, `message_consumed` events). Unconsumed messages have no delivery proof; team broadcasts are not consumed by the specialist mailbox. Legacy snapshots without consumption fields say "delivery not recorded".
- **Reviews & artifacts** — review rounds, verdicts, escalations and registered artifact versions.
- **Gates & delivery** — final status, per-gate pass/fail with notes, human-signoff gates, any `merge_blocked` problems, and autonomous integration rounds the runtime refused before delivery (`autonomy_delivery_refused` with the failed gates).
- **Integrity flags** — evidence-based checks for states the current runtime is designed to prevent: delivery despite failed gates, unreviewed artifacts merged, acceptance without a deliverable, delivery with zero calls, reviews against nonexistent work, and ready tasks with no recorded execution. These fire on older checkpoints that exhibit the failures; simulated demos are exempt.

The **Activity** panel is the runtime event timeline: blackboard messages, task dispatch and state transitions, starts/completions, reviews, model calls (with tokens, cost, latency, attempt, fallback and error evidence), mailbox consumption, decisions, issues, gates and delivery. Filter chips narrow it to Messages, Tasks, Reviews, Steps, Calls, Gates or System; search covers event text and evidence. A `model_call_started` event with no matching call log is shown as **in flight — no completion recorded**, which is how a call running at checkpoint time appears.

All checkpoint text is escaped before rendering; hostile titles, objectives, messages or notes display as literal text.

### Development

Run `npm ci`, then `npm run build` after editing the source. Run `npm test` for graph and fixture tests and `node ui-test.js` for the Edge smoke test. Optionally pass a spawned swarm checkpoint path to the smoke test. Run `node live-test.js` to check the live page, and `node panel-test.js` to check the chat panel, against the built server and a mock provider. Set `BROWSER_CHANNEL=chrome` for Chrome.

Fixtures in [fixtures/](fixtures/) cover the observability surfaces:

- `checkpoint-run.json`, `checkpoint-executing.json`, `checkpoint-healthy.json` are written by the real compiled coordinator with a local mock provider (mailbox consumption, dependency unblocking with automatic execution, revision escalation, blocked dependents, a blocked merge attempt, then delivery). `checkpoint-executing.json` is captured mid-call and records a running task plus an in-flight model call. These coordinator-path runs record specialist calls only; leads and the orchestrator appear as configuration.
- `checkpoint-autonomy.json` is a compact checkpoint written by the real compiled autonomous engine (`runAutonomousSwarm`) with a deterministic local mock provider: a two-team run with recorded calls on all three tiers (orchestrator planning/integration, lead decomposition/review/follow-up, specialist execution), mailbox consumption at every tier, a revise-then-accept cycle, a refused first delivery round (`gate_shape_lock` failed) and a second round that delivers with passing gates. Regenerated with the current runtime, it carries the persisted `autonomy_completed` event (final status and recorded call count). Round numbering is 1-based and consistent across decision contexts, emitted events and the persisted counters: the generator keys its scripted refusal on the INTEGRATE context's `integration_round` (1 = first delivery attempt), and lead rounds count the initial decomposition as round 1 with follow-ups continuing 2, 3, ... (the `lead_rounds` counters in the autonomy state; `max_lead_rounds` bounds the follow-ups).
- `checkpoint-legacy.json` and `checkpoint-legacy-integrity.json` are older-format snapshots: the first lacks events, call logs and consumption fields; the second exhibits the delivery/review integrity failures documented in the reassessment.
- `checkpoint-xss.json` carries hostile markup in every rendered field.

Regenerate the coordinator fixtures with `node fixtures/generate.mjs` and the autonomous fixture with `node fixtures/generate-autonomy.mjs` from `viewer/` after building the parent repository (`npm run build` at the repo root). The generators trim only large prompt strings (`system_prompt`, `prompt_used`); all telemetry fields are verbatim. Tests read the static fixtures, so they do not depend on the runtime build.

### Limitations

The viewer cannot show what the checkpoint does not record. Live in-flight calls appear only when a checkpoint is written during execution (schema v2 writes one before each provider call). Usage derived from call logs may under-count pre-repair attempts, matching the runtime's own accounting: the autonomous engine aggregates a specialist's tool-loop round-trips into one call log, so the budget snapshot can count more provider attempts than there are call logs (tokens still reconcile exactly). Message delivery is proven only by recipient consumption. Autonomous runs record orchestrator and lead reasoning calls in the same checkpoint; host-driven reasoning loops, where present, are separate runtimes. The runtime emits `autonomy_completed` before its final checkpoint write, so checkpoints written by the current runtime — including the regenerated `checkpoint-autonomy.json` fixture — carry the completion event (status and recorded call count); checkpoints written by older builds lack it. The viewer invents no telemetry.
