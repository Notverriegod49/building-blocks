# Specialist communication

Autonomous leads get the specialist roster when assigning work. Single and batch reviews use the shorter lead prompt with the same contracts, scope, conventions and review rules. Old checkpoints without that prompt keep the original lead prompt.

## Speaking up

The coordinator records an intent at task start without calling a model. It includes the task ID, specialist, objective and up to 16 resource names. Supply strings or lists in task inputs under `path`, `files`, `owns` or `artifacts`. The runtime also recognizes filename-like text in the objective and output specification. Overlap uses exact names, so use consistent workspace-relative paths. These hints confer no ownership or write permissions.

Send updates for decisions others depend on, changed interfaces, hazards, duplicates, blockers or specific questions. Omit routine status. A specialist can put an optional array in its final envelope, for example

```json
{
  "updates": [
    {"kind":"interface_change","body":"Use item_id instead of sku in the import row."},
    {"kind":"warning","body":"Two migrations use version 17."},
    {"kind":"question","to":"api_editor_1","body":"Which field holds the external ID?"}
  ]
}
```

## Short messages

Every recipient pays for a message, so the runtime keeps them short.

- **Limit.** A message is plain English. One sentence is usually enough, but it can take up to 2,000 characters when peers need the detail. Peers see all of it, unless their digest is full.
- **Checks.** The runtime refuses messages that are too long, mostly in a non-Latin script, mostly symbols or encoded data, or that repeat themselves. It tells the author why. This costs no model call.
- **Reward.** Each specialist has an allowance of 12 messages. One of at most 240 characters costs half, so an agent that stays short can send twice as many.
- **Penalty.** A refused message costs one message of the allowance and never arrives.
- **Judge.** In autonomous runs the team lead also judges the messages while it reviews the author's task. A vague, wrong or needless one costs two more and goes to nobody else. This needs no extra call. In swarms that you drive yourself, only the automatic checks apply.
- **Safety.** An interface change, blocker or answer still gets through when the allowance is used up, to at most twice the number. A bad mark doesn't hold it back. From a specialist without tools, which can't try again, a long message is cut, and a flawed one of these three kinds is delivered. Both cost extra.

Two alternatives cost more than they save. A separate judge for each message needs a call of several hundred tokens for a message that is usually under 60. Agents also can't exchange internal model states ("neuralese"): provider APIs only accept text, and different models don't share an internal format. An invented shorthand would need translation calls for the user and make mistakes harder to notice.

## Fields

The other kinds are `decision`, `blocker` and `answer`. When a specialist already has tools, `peer_update` accepts one such object during execution. To answer, send `{"kind":"answer","reply_to":"<question id>","body":"Use item_id."}`. When a digest is too full for a long message, peers see its first 240 characters, marked `(cut)`, and use `{"read":"<received id>"}` with the same tool for the rest. Tool-free specialists get previews only. The coordinator supplies sender, task, timestamp and ID. Invalid updates return tool feedback or record an `update_dropped` event. Updates cannot approve contracts, change permissions, modify limits or count as review evidence. Use the usual contract proposal and approval process.

## Routing and timing

- Teams that copy the same suggested team do the same kind of work, such as migrating different folders. They form a crew. A decision, warning or interface change from one of them reaches the others' running and later tasks, at most three per digest and eight per task, after everything more direct. Crew news never reopens a review. Members can also ask each other questions.
- In a shared or copied workspace, a path means the same file for every team, so overlap counts across teams.
- Intents go to teammates with overlapping resources. Untargeted updates also go to direct dependents and contract neighbors. Direct `to` requires a different specialist on the same team, in its crew or on a contract-linked team. For other destinations contact the lead through `swarm_message`. The host tool still checks sender provenance and `message_policy`.
- The coordinator indexes recent updates by resource, dependency, specialist and contract team. Each topic holds 64 references. Overflow evicts the oldest entry at the lowest priority. A task gets a digest at execution and between tool turns, ordered by severity, direct relevance and recency. Exact repeats from a task are dropped. A revised or retried task gets earlier updates again, because each attempt starts a new conversation. A crowded digest can defer lower priority entries. A single provider call already underway cannot receive new input.
- Reviewers see pending interface changes and replies as untrusted data. An acceptance based on an outdated digest returns to review. An interface change affecting accepted work creates one open issue per affected team for integration. It never automatically reruns the author.
- Questions require a recipient. A running specialist can answer in its loop. Autonomous runs can ask a finished specialist once using its own bounded deliverable, the shared call guard and budget, no tools, no retry and at most 500 output tokens. The runtime checks when the question is asked, when either side finishes a task, before a review and before integration. The asker keeps working and sees the answer on its next tool turn. It records an unanswered reply on expiry, failed admission, exhaustion or final sweep. Replies are addressed to the original task. A finished asker may have only a review or checkpoint left to receive the reply. Host-driven runs have no automatic answer calls.
- Private updates and deliverables reach only private tasks. A public task that depends on private work is told what was withheld. Questions and answers require matching privacy. Messages are redacted and treated as data. Checkpoints store `updates`, task `update_receipts`, question deadlines and pre-call claims. Resume rebuilds indexes and never retries a claimed answer. An interrupted claim can end unanswered. The viewer shows counts by kind separately from host mailbox receipts.

## Limits

Use `limits.communication: false` to disable intents, peer updates and answer calls. This leaves the existing host mailbox available. Numeric settings are positive integers.

| Setting | Default | Maximum |
|---|---:|---:|
| messages_per_agent | 12 | 64 |
| message_chars | 2,000 | 4,096 |
| digest_chars | 6,000 | 8,192 |
| question_seconds | 30 | 300 |
| answer_calls | 8 | 128 |

`messages_per_agent` is the allowance described [above](#short-messages) and covers authored peer updates including answers. Runtime intents and unanswered notices are separate. Choose enough digest space for a full row including IDs. Rows that do not fit are omitted.

## Mock measurements

Run `npm run bench:efficiency -- --large` for single and batched reviews. The benchmark checks that 400 tasks use at most 10% more estimated input per task than 46. Values below use single reviews and serialized request characters divided by four, rounded to whole tokens. The first column of measurements comes from the original roadmap baseline, the next two from when communication was added, and "Now" from December 25, 2026. No model sent a peer update in this run.

| Tasks | Original input/task | Short reviews only | Short reviews and communication | Now | Calls |
|---:|---:|---:|---:|---:|---:|
| 46 | 2,927 | 2,719 | 2,726 | 3,462 | 102 |
| 400 | 4,071 | 2,324 | 2,329 | 2,669 | 810 |

Most of the increase came when leads began to plan with the accepted work of the teams they build on, and specialists began to get the results their lead names for them. No benchmark shows yet whether that improves the work. Reviews are batched by default, which brings it to 3,026 at 46 tasks, 2,490 at 100 and 2,170 at 400.

Run `npm run bench:efficiency -- --change` for a different workload. Each of eight teams has one producer and the rest depend on it. The mock producer changes the import path from v1 to v2 when it finishes. It returns the same module in both runs and announces the change only when enabled. Consumers choose v2 exactly when their team's marker is in their prompt. Reviews are scripted to accept either version. The run tests delivery to later tasks. It does not measure whether real models notice, communicate or fix a change.

| Tasks | Dependents stale off / on | Input off | Input on | Extra input | Extra output | Calls each |
|---:|---:|---:|---:|---:|---:|---:|
| 46 | 38 / 0 | 94,851 | 108,216 | 13,365 | 132 | 102 |
| 400 | 392 / 0 | 636,092 | 736,641 | 100,549 | 132 | 810 |

Before messages got short IDs, one-line rows and shorter instructions, the extra input at 400 tasks was 137,198 tokens. It is now 27% lower.

## Live runs

`scripts/live-swarm.ts` runs two small teams on a real model. The store team changes prices to whole cents, picks a new field name and makes unknown items throw. The client team updates two files that use the store. The runtime runs the tests before delivery, and the script runs the original test again afterwards. It refuses a call that could pass your dollar cap, counting each byte sent as a token and the longest allowed reply. The cap relies on the prices you enter.

```bash
npx --no-install tsx scripts/live-swarm.ts google --input 3 --output 15 --cap 1 --out result.json
```

`--input` and `--output` are the model's prices per million tokens. The provider needs the same settings as the [smoke test](../scripts/provider-smoke.ts).

On December 22, 2026, `gemini-4-neon` with medium thinking delivered the last three runs, with tests passing.

| Run | Time | Calls | Input tokens | Output tokens | Cost |
|---:|---:|---:|---:|---:|---:|
| 1 | 127 s | 21 | 75,600 | 16,010 | $0.47 |
| 2 | 169 s | 21 | 78,734 | 17,335 | $0.50 |
| 3 | 123 s | 21 | 75,610 | 15,841 | $0.46 |

In all three, the store specialist announced the new field and the new error without being asked for a message, and both client specialists received it. The client lead chose to wait for the store team, so its specialists also got the accepted result. These runs therefore show that a real model speaks up, not that the message was what made the change succeed. Nobody asked a direct question.

Five earlier runs failed. They exposed problems that are now fixed: Gemini rejected the plan schema, plans lost required gates, a lead that asked for input never got it, and Gemini left out fields that only one action needs. Three specialists are far from hundreds.

Add `--scenario same-file` for a smaller run. Two agents fix different functions in one file at the same time, each in a [private copy](execution.md#separate-task-workspaces) that merges on acceptance. The same model delivered the only run so far, on December 22, 2026, in 83 seconds with 14 calls for $0.23. Both agents rewrote the file while the other was working, and the merged file passed the test. One run on one tiny file says nothing about how often real agents conflict.

Two more runs that day used the same model through a coding agent instead of the API, so their times aren't comparable. The first repeated the same-file scenario. The second gave both teams private copies. Both delivered with tests passing and produced a [pull request branch](execution.md#pull-request-output), with one commit per team. In the second, the store specialist again announced the new field and error unprompted, and both client specialists received it before editing.

On December 24, 2026, Claude Sonnet ran the two-team scenario through Claude Code three times before and three times after agents were asked for short messages, with a limit of 240 characters at the time. All six runs delivered with tests passing. The store specialist announced its new interface in two of three runs each time. The announcements were 235 and 261 characters before, and 140 and 188 after, with the same field, error and removal named. Six runs are too few to compare total token use.
