# Workspaces, tools and executable gates

Specialists normally return text. With execution enabled, they can also read, change and test files, and the server can check the result itself before it accepts a delivery.

Execution is off by default. The operator enables it in the server config file, and each swarm then opts in. It isn't available over the HTTP gateway.

> **`fs_write` with `run_command` lets a model run code on your machine.** A specialist can change a file that your test command then executes, with your user's permissions and network access. The checks below limit mistakes. They are not a sandbox. [Run commands in a container](#run-commands-in-a-container) to keep them away from the rest of your machine, and use a disposable checkout.

## 1. Enable it on the server

Add an `execution` section to the file you pass with `--config`:

```json
{
  "models": {},
  "execution": {
    "root": "/home/me/swarm-work",
    "commands": {
      "test": { "argv": ["node", "--test"], "timeout_ms": 60000, "description": "Run the unit tests" }
    }
  }
}
```

- `root` is an existing absolute directory. Every workspace must be inside it.
- Each command is a fixed argument list that runs without a shell. Models choose a command by name and can't add arguments. The default timeout is two minutes.
- `"accepts_files": true` on a command lets a specialist run it on up to 50 files, such as the tests for its own part. Use it for test runners and linters that take file names last. The server checks that each path is an existing file in the workspace, refuses names that could be read as an option or a pattern, and adds them after `argv`. Gate checks always run the command as you wrote it.
- Commands don't receive API keys or other environment variables beyond basics like `PATH` and `HOME`.
- On Windows, `npm` and other `.cmd` files can't start without a shell. Call Node directly, for example `["node", "C:/path/to/npm-cli.js", "test"]`.

### Run commands in a container

Add `container` to the server's `execution` section. Every command, including gate checks, then runs in a new Docker or Podman container:

```json
{
  "execution": {
    "root": "/home/me/swarm-work",
    "container": { "image": "node:22-bookworm-slim" },
    "commands": { "test": { "argv": ["npm", "test"] } }
  }
}
```

Pull or build the image first. The server never downloads one. If the engine or image is missing, the command fails. It never runs outside a container instead.

| Setting | Default | Meaning |
|---|---|---|
| `image` | Required | A Linux image that has the programs your commands use |
| `engine` | `"docker"` | `"docker"` or `"podman"` |
| `network` | `false` | Set `true` to allow network access, which also lets agent-written code send data out |
| `memory` | `"2g"` | Memory limit, such as `"512m"`. Swap is off |
| `cpus` | `2` | CPU limit |
| `pids` | `512` | Limit on processes and threads |
| `user` | Your user on Linux and macOS, the image's user on Windows | `"uid:gid"` inside the container. With rootless Docker, use `"0:0"`, which maps to your own user |

What a command can reach:

- **The workspace**, mounted at `/workspace`. It can change files there, except in `.git` and `node_modules`, which are read-only because your own tools run code from them. Put caches and reports somewhere else in the workspace, or in `/tmp`.
- **A private `/tmp`** of up to 1 GB, which counts toward the memory limit. The rest of the image is read-only.
- **Nothing else on your machine.** Your home folder, environment variables and other workspaces aren't there. It has no extra Linux privileges. Proxy settings are cleared too, even with `network` on, because they can hold a password.

Before you use it:

- Dependencies must work on Linux. Packages with native code that you installed on Windows or macOS won't load. Install them in a container.
- If a dotenv file is in the workspace, commands are refused, because they could read it. Files ending in `.example`, `.sample` or `.template` are allowed and readable. Move the file, or use [separate task workspaces](#separate-task-workspaces), which leave dotenv files out of the copies. Gate checks still run in main, so they need it moved. Dotenv files inside `.git` and `node_modules` aren't checked, because published packages sometimes contain them. Commands can read those folders, so keep secrets out of them.
- If a command is cancelled and its container then takes more than 8 seconds to be created, a container that never ran can be left behind. Its name starts with `bb-`. You can remove it with `docker rm`.
- The engine must be on `PATH`, in a folder outside `root`.
- Use Linux commands and paths in `argv`, such as `npm` instead of `C:/…/npm-cli.js`.
- Containers share the machine's kernel, so use a VM for code you consider hostile. Review what agents changed before you run it yourself outside a container, including `package.json` scripts and tool configuration.

The automated checks run real containers with Docker and rootless Podman on Ubuntu. Docker Desktop on Windows and macOS is untested.

## 2. Opt in for a swarm

Create the workspace directory yourself, such as a fresh clone or `git worktree`. Then pass `execution` to `swarm_init` or `swarm_run_autonomous`:

```json
{
  "request": "Fix the failing date parser",
  "execution": {
    "workspace": "date-parser",
    "allow": {
      "*": ["fs_list", "fs_read", "fs_search"],
      "backend_engineer": ["fs_list", "fs_read", "fs_search", "fs_write", "run_command"]
    },
    "required_gates": [
      { "gate_id": "tests_pass", "criteria": ["The unit tests pass"], "check": { "type": "command", "command": "test" } }
    ]
  }
}
```

Without `allow`, every specialist gets the three read-only tools. A role entry replaces the `*` entry. A profile's `tool_allowlist` can narrow the grant but can't widen it. Only one open swarm can use a workspace.

| Tool | What it does |
|---|---|
| `fs_list`, `fs_read`, `fs_search` | Browse and read text files up to 2 MiB. |
| `fs_write` | Change exact pieces of a file, create one, or replace one in full. An edit applies only if its text matches one place, and either all edits of a call apply or none. Replacing a whole file needs the hash from the latest read, so specialists can't silently overwrite each other. |
| `run_command` | Run a configured command. Commands and writes take turns. |
| `artifact_read` | Read a long upstream deliverable in full. Offered in any swarm when a task's inputs include an `artifact_ref`. |

File tools refuse paths that leave the workspace, including through links. They take turns with commands, but another program that swaps files at the same moment could still win a race, so keep other writers out of the workspace. `.git` and `.env` files are hidden and can't be read or written through the file tools. A command you configure can still reach them.

File contents that a specialist reads are sent to its model provider. What it changes is also sent to its reviewer's. Specialists with workspace tools need a model that supports tool calling.

### What planners see

In an autonomous run, the orchestrator and team leads get a short map of the workspace when they plan, as long as some role may list, read or search files. Leads name the files each task changes, and keep two tasks from changing the same file unless one depends on the other.

- The orchestrator gets up to 4,000 characters of file names by folder. Files whose full path the request names are kept when not everything fits.
- A lead whose team may list, read or search files gets up to 3,000 characters of file names. If the team may read or search them, the lead gets up to 5,000 characters of declarations with line numbers. Classes and exported objects in JavaScript and TypeScript include their members. The files a team owns come first, then the files those import, then files that share words with its mandate. Folders that only other teams own are listed with a file count, and code owned by other teams is left out unless this team's files import it. Files that match weakly are listed without declarations.
- Ownership comes from the paths in a plan's `owns`. Imports are read from relative JavaScript and TypeScript paths and from Python modules.
- Leads who may see code also get the module type, the test, build and lint scripts and the package names from the root `package.json`, in up to 500 characters.
- Each planning round builds a new map. Leads that plan within a second of each other share one scan. While a file tool or command is using the workspace, the map leaves out contents it hasn't read yet.
- It covers up to 5,000 files. Each lead can have up to 400 read, 256 KB each, and a shared scan reads up to 1,000. It skips dependency and build folders, Git metadata, dotenv files and symbolic links, doesn't read files with hard links, and removes detected secrets. Folders that don't fit are listed with a file count, in up to 600 more characters.

In a small live check, `gemini-4-neon` with medium thinking planned three changes to this repository from requests that named no files. With the map, every plan named the main source file to change. Without it, every coding task told the specialist to find the files first.

File names and declarations go to the planning models. If any task is private, planners stop getting the map, unless `privacy.default_private` keeps every model private.

### What specialists start with

A task whose `inputs.files` lists paths starts with their contents, so it can begin with a change instead of a round of reading. Autonomous leads list the files when they plan. If you dispatch tasks yourself, set `inputs.files`.

- It works for roles that may use `fs_read`, and gives them the same text and `sha256`.
- Up to 40 files and 24,000 characters are included, in the order listed. A file that doesn't fit whole is left for the specialist to read.
- The contents are read when the task starts, and aren't saved in the checkpoint.

### What reviewers see

A lead reviewing a task gets a diff of the files the author wrote, next to the author's report and the list of tool calls.

- The diff shows three lines around each change. Detected secrets are removed. It holds up to 16,000 characters. If it is longer, the largest files are cut, with a note.
- It covers `fs_write`, over all review rounds. Files that a command changed aren't in it. [Separate task workspaces](#separate-task-workspaces) include those.
- After a server restart it covers only files written since then.
- It is dropped once the task is accepted.

### What the orchestrator sees

Before it delivers an autonomous run, the orchestrator gets what the server recorded, next to what the authors reported:

- The files each accepted task wrote, up to eight per task. Files that a command changed are included with separate task workspaces or a combined review.
- The last run of up to six commands by accepted tasks, failed ones first: exit code, the last 600 characters of output, and whether files changed afterwards. If another command ran later and the server didn't track what it changed, the entry says that. With separate task workspaces the runs happened before merging, which the entry also says, and runs from a failed attempt are left out.

It doesn't replace [gate checks](#executable-gates), which run again on the final workspace. Private tasks are left out.

### Separate task workspaces

Set `"isolation": "task"` inside `execution` on `swarm_init` or `swarm_run_autonomous`. Repeat it on resume. The default is `"shared"`. Task mode requires a writable checkpoint directory. Both entry points choose a checkpoint if you omit the name. Keep checkpoints outside the project.

A specialist with write or command access gets a copy on its first workspace call. The server locks main while copying. Commands in separate copies can run together. Read-only grants use main. Provider retries and explicit retries of interrupted tasks start fresh. A normal reviewer revision keeps the copy.

- Use regular files and directories. Each snapshot allows 20,000 files and 256 MiB. Links and special files can stop a task. Copies skip Git metadata, all `.env` variants, `.building-blocks-checkpoints` and dependency trees. Only file contents merge. Mode-only changes, empty directories and file-to-directory replacements are unsupported.
- The top-level `node_modules` is linked for commands. File tools cannot follow it. Install dependencies beforehand. Without a [container](#run-commands-in-a-container), commands can change shared dependencies, other tasks and main with your user permissions, so **separate copies are not a sandbox**. In a container, a command sees only its own copy and read-only dependencies. Private routing does not keep merged files secret from other workspace users.
- The server uses `bb-task-<uuid>` directories in the OS temporary directory, outside the execution root. Keep them and the checkpoint on the same host until recovery finishes. Base files use content hashes and copy-on-write where supported. Budget disk space for each active copy, base and staged changes.

Reviewers get up to 64 changed paths from the runtime, including command edits and deletions, and a diff of those files. The diff has secrets removed and stops at 16,000 characters, with a note of how much was cut. Files over 256 KB appear by hash. It needs Git on PATH.

Build output stays in the copy. Files matched by `.gitignore` and reports written by command checks aren't merged. Reviewers see them under `not_merged`. A file you track despite an ignore rule is also left out, so add a `!` exception for it. Ignore rules come from the task's starting snapshot, so later rule changes affect only new copies. Without Git on PATH, they don't apply.

The server compares the submitted files with their base and current main under the main lock. It skips identical results. For concurrent UTF-8 edits it runs standalone `git merge-file` with fixed arguments and user configuration disabled. Git must be on PATH for these merges. This preserves line endings and needs no repository.

Any conflict stops the whole plan before installation. Overlapping edits, competing binary edits, different creations and delete versus edit go back to the author. The review keeps its original verdict and lists up to 12 conflicts in `merge_conflicts`. The author must reapply **all** intended edits to a fresh copy. The normal review limit and escalation apply.

A clean plan installs in acceptance order before dependents start. Each merge advances the workspace revision. Gates, combined change review and approvals use main. Combined review uses the bounded merge paths in task mode. Missing or omitted files can make it incomplete.

The checkpoint identifies a saved merge plan. Resume with the same grants to finish interrupted installs. Installation uses local hard links, temporary sibling files and per-file receipts. Outside programs may see intermediate states. Keep other writers out. Unexpected changes during installation can block recovery and require manual reconciliation. Preserve the task directory and any `.bb-task-*` backups. Missing temporary data, a failed disk or a lost checkpoint can prevent recovery.

The server removes completed copies and reports unmerged work at shutdown. It leaves uncertain copies alone, including those with a `running` marker after a crash. Check for live processes before removing leftovers.

## 3. Executable gates

A gate with a `check` is decided by the server. A model or host can't pass it by saying so, but an explicit `passed: false` still fails it.

| Check | Passes when |
|---|---|
| `{ "type": "command", "command": "test" }` | The command exits with code 0. |
| `{ "type": "file", "path": "report.json", "contains": "total", "json": true }` | The file exists and meets the optional conditions. |

- Checks run each time the orchestrator tries to deliver, and each time you call `swarm_merge`.
- Commands run first, then file checks look at the result. If you have several command checks, the set repeats until a full pass changes no file, up to three times. Changes in `.git` and `node_modules` aren't compared. Commands that never settle, or workspaces over 20,000 files or 256 MB, fail. Combine the checks into one command instead.
- Gates in `required_gates` must stay in the plan with the same check, owner, criteria and human approval. Host plans can add checks using configured commands. Autonomous plans can do the same, but a `report` and its thresholds need prior approval in the profile or required gates.
- With `requires_human`, a gate needs both a passing check and a human decision.
- Evidence becomes stale when accepted work or the workspace changes through the server, and it's discarded on resume.

Each entry in `gate_results` has a `trust` value:

| `trust` | Based on |
|---|---|
| `executable` | A check the server ran. See `evidence` for the exit code, output and time. |
| `human_verified` | A [signed decision](approvals.md) verified with an operator-configured key. |
| `human_asserted` | A decision submitted for a `requires_human` gate. The server doesn't verify who made it. |
| `host_asserted`, `model_asserted` | A claim from the MCP client or the orchestrator model. |
| `issue_scan` | No claim. No blocking issues were open. |
| `none` | Nothing. The gate failed. |

A passing check proves only what the command tests. Specialists with `fs_write` can edit the tests too, so review the diff.

### Team scope

A gate may include `"teams": ["api", "web"]`. Use a nonempty list of planned team IDs or omit it for swarm-wide coverage. The owner tier is independent of scope. A plan may widen a required scope, including by omitting the list. It cannot remove a covered team or turn a global requirement into a scoped one.

Full delivery still requires all gates. With `partial_delivery: true`, failed, pending or unverified gates withhold their covered teams. Exclusion propagates through task dependencies, artifact references and contracts. Scope controls delivery only. Checks still run in the shared workspace, and evidence freshness still depends on the whole work fingerprint.

## Independent review

Set `review_policy` at initialization or on a new autonomous run. Repeat the original value on `swarm_resume`, or omit it for the default. A continuation cannot change it.

- `different_agent` (default) excludes the current specialist and every agent recorded as producing an envelope for this task, including earlier revisions and handoffs. A new task ID starts a separate history. The server cannot infer undeclared copying. Manual `swarm_review` checks the supplied ID (defaulting to the team lead) but cannot authenticate it.
- `different_family` also requires a runtime review outside every recorded author family. Use autonomous execution for the review. The lead keeps its agent ID. The router tries its eligible binding and fallbacks, then other eligible configured aliases. In assisted mode those aliases must be in the approved pool and fit the per-call planning estimate under the ceiling. Private work requires private tags. The ordinary call guard and budget reservations still apply. An impossible configuration fails initialization. If no eligible route remains during review, the run pauses with `awaiting_human` and the task stays unaccepted. Continue after a transient outage or start a new run if configuration needs to change.

For OpenAI, Anthropic and Google, the family is the provider name, so `gpt-5` and `o3` are both `openai`. The model that actually ran counts, including after a fallback. Inherited and OpenAI-compatible routes need an explicit `family` on the model entry, because the server can't see which model is behind them. Use the same label for the same vendor everywhere, for example `"family": "openai"` for a gateway that serves OpenAI models. Aliases of one provider/model share overrides. Conflicting overrides make the family unknown. Unknown families cannot establish separation. These labels rely on configuration and cannot attest to the backend behind a gateway.

`swarm_status.reviews` counts all, independent and different-family reviews. For the reviewer, model and family of each one, call `swarm_log` with `event_type: "review_recorded"`. `independent` records runtime agent separation. `different_family` records the additional family check. Host assertions and legacy reviews without provenance get no independence credit. A strict checkpoint with missing accepted-work evidence is refused.

## Combined code review

For autonomous code work, set `"change_review": "full"` on a new `swarm_run_autonomous` call. Keep executable build and test gates. Omit the setting to leave combined review off. The checkpoint remembers the selection. Old runs stay off.

After lead loops settle, `"team"` reviews each team's accepted work for naming, patterns, error handling, duplication and contract fidelity. `"full"` also checks across teams before integration. Each whole-change pass has its own request. The defaults are correctness, security, tests and consistency. For a subset, use for example

```json
{"change_review":"full","change_review_passes":["correctness","tests"]}
```

The orchestrator reviews with a dedicated prompt and no tools. The runtime checks agent identity and, under `different_family`, intersects eligible aliases across authors. A private input requires a private route. In a shared workspace these checks include every task because files can have several writers. With any private task, corrections also require private routing. All review requests share the normal admission, budget, cancellation and retry machinery.

### Review a swarm you drive yourself

In a host-driven swarm the orchestrator calls the same review with `swarm_review_change` when all tasks are accepted. The server splits the work, writes each brief, checks every quote and asks for a second opinion on blocking findings. Reviewers can be any model:

- **The server calls them** when the orchestrator's tier is bound to a model it can reach. `reviewer_model` picks another registered model, and then no other one steps in.
- **Your subagents review** when the orchestrator is the connected app itself. The result lists `open_reviews` without their briefs, so your own context stays small.

How many reviewers you get depends on the change:

- **A small change gets one**, up to about 24,000 characters of code in total. It checks team conventions, correctness, security, tests and consistency in one brief. Code that looks security-sensitive, such as sign-in, secrets, payments or SQL, also gets a separate security reviewer.
- **A larger change gets a separate reviewer for each of the five.** When two reviewers report the same defect on the same line, you see it once, and a confirmed one isn't checked again. In December 2026, three live runs each way with Claude Sonnet on four small files found all three planted defects every time. One reviewer used 69% fewer input and 76% fewer output tokens than five.

Name `passes` to choose separate reviewers yourself. Every blocking finding still gets a second opinion.

Each subagent makes two calls:

```json
{"swarm_id":"sw_1","review_id":"rev_1","reviewer":"model name"}
{"swarm_id":"sw_1","review_id":"rev_1","reviewer":"model name","findings":[]}
```

The first returns the brief. A `second_opinion` is answered with `confirmed`, the positions of the candidates that are real. Give it to another reviewer than the one who reported the defect. The server can't check who answers, so these results are marked `host_asserted`. Briefs contain code, so a swarm with private work needs a `reviewer_model` tagged `private` instead. Subagents need to use the same server connection. Otherwise fetch the brief yourself and pass it on.

Call `swarm_review_change` with only `swarm_id` until nothing is open. To fix a finding, dispatch a task to the same team with `replaces` set to its `task_id`. The specialist gets the findings, and the correction takes the old work's place at delivery. Then review again. Unchanged groups keep their verdicts. If a correction is rejected or fails, dispatch another one with the same `replaces`. A pass with unresolved findings stays selected when you change `passes`. After a review by one reviewer, fix its blocking findings before you name `passes`. While any task is private, every correction is too, because findings can quote private work.

`swarm_merge` refuses while a finding blocks, a review is open, work was accepted after the review or the swarm was resumed since. A swarm that never called `swarm_review_change` merges as before. With `different_family`, only reviewers the server calls count.

### Inputs and coverage

- With execution enabled, the reviewer receives current workspace text for files last written by accepted tasks. The runtime tracks successful writes and compares workspace snapshots around specialist commands. It keeps up to 256 changed paths per command. Snapshot limits, protected files, links and skipped directories apply. Deleted and unreadable files have no reviewable text and are listed as skipped. Findings about a deleted file are dropped. Changes outside tracked tools may escape review.
- Repository guidance comes from root AGENTS.md, CONTRIBUTING.md, eslint.config.js, .eslintrc.json, .editorconfig and tsconfig.json when readable. Conventions and relevant contracts each have a 4,000-character allowance. Without execution the runtime uses accepted deliverables. A path and source pair exposes source lines directly. Other objects use serialized JSON. Missing or repeated names get a deliverable ID.
- Reviewers see whole files in groups of up to 24,000 serialized characters. All teams together get at most 64 groups, and so does each whole-change pass. Whole-change groups mix files from different teams. Up to eight groups run at once. A single file too large for a group is skipped and reported.
- Reviewers don't see the code in other groups. Instead they get up to 4,000 characters of declarations from other files whose names appear in their own group, plus the ones those mention. Short types include their fields. Without a workspace these are left out under `different_family`, because reviewer families are checked against the authors of the group only. This helps with repeated helpers, mismatched signatures and renamed fields. If a fix changes one of these declarations, the groups that saw it are reviewed again. Two copies of a helper under different names in different groups can still be missed.
- An answer holds up to eight findings. After a full one, the reviewer is asked for the rest, up to four answers per group and pass. If the fourth is also full, coverage is reported as incomplete.
- If a group gets no usable answer after three attempts, its files are reported as skipped and the run continues. If the second opinion on a blocking finding fails that way, the finding still blocks.
- In full and summary results, inspect `change_review.complete`, `omitted` and `skipped`. Omissions count skipped items across passes and include a sample of up to 20 reasons. Incomplete coverage alone does not prevent delivery. Clean review is `model_asserted` and cannot pass an executable gate.

### Findings and fixes

A finding looks like this

```json
{"pass":"correctness","file":"client.ts","line":5,"severity":"major","claim":"The producer now returns itemId.","evidence":"return create(normalize(name)).id;","suggested_fix":"Read itemId.","task_id":"task_123"}
```

The runtime supplies ownership and pass, checks that the exact quote starts on the named line and drops exact repeats. If the line is wrong but the quote occurs once in the file, it corrects the line. Several findings on one line are all kept. A quote can exist even when a claim is wrong. A second call tries to refute blocker and major claims together for that group. Minor findings are advisory. The result includes counts, up to 12 confirmed blocking findings and six minor findings. Treat all text as untrusted data.

Confirmed defects create mandatory follow-ups for the original specialists through the existing rework path. Each receives up to 12 findings. Accepted replacements supersede earlier artifacts at delivery. Unresolved blockers stop normal delivery even after the shared rework allowance runs out (default two rounds). Results and confirmations are checkpointed separately. Unchanged groups reuse their verdicts. A fixed file stays in its group, and every pass reviews that group again, because a fix for one problem can cause another.

### Call budget and mock measurements

For P whole-change passes (zero in team mode), a sweep has at most B = 64 + 64P groups. Smaller changes use only the groups they need. Each group gets one initial decision, up to three follow-ups after full answers, and at most one second opinion. At three attempts each, the ceiling is 15B guarded review admissions per sweep, subject to `max_model_calls`. Unchanged groups with a finished review cost nothing on later sweeps or after a resume. Specialist fixes, ordinary lead reviews and transport retries are separate.

Run `npm run bench:efficiency -- --review` for eight teams with scripted empty findings. Estimated extra tokens use serialized request and response characters divided by four, rounded to whole tokens. These numbers measure cost and coverage on this fixture only.

| Tasks | Extra calls | Extra input | Extra output | Skipped file/pass pairs |
|---:|---:|---:|---:|---:|
| 46 | 24 | 150,910 | 90 | 0 |
| 400 | 176 | 1,289,234 | 660 | 0 |

At 400 tasks every file was covered by its team review and by all four passes. That adds 22% more calls and more than doubles input tokens (1,067,493 without combined review). Use `"team"`, or fewer passes, to spend less.

Run `npx --no-install tsx scripts/change-review.ts` to exercise scripted detection and confirmation. The fixture includes inconsistent errors, a duplicate helper, a stale field, missing validation, a missing test and clean code. For an optional paid run configure a [smoke provider](../scripts/provider-smoke.ts) and append `--live openai` or another configured provider name. Only combined review calls use that provider. The harness limits it to 14 adapter calls, 2,048 output tokens per request, 39 total guarded admissions and a 70,000-token conservative budget. It matches findings to planted defects by line and wording, and lists misses and unplanned findings. Check the claims by hand. For Google models set `SMOKE_GOOGLE_MODEL` and `SMOKE_GOOGLE_THINKING`. Thinking counts as output, so it raises the output and token caps four times.

One live run used `gemini-4-neon` with medium thinking on December 22, 2026 (11 calls, 28 seconds). Checked by hand, it reported the stale field, the missing validation and the duplicated helper. It didn't report the inconsistent errors or the missing test. At the time, different findings on the same line were merged, which may have hidden one. It also found an unplanned defect that is real: names made only of spaces pass the check. One small run says little about larger changes.

After that merging was fixed, a second run took 11 calls. Checked by hand, it caught four of the five planted defects, now including the missing test. It only partly caught the inconsistent errors, although the script counts all five. Its two unplanned findings are real and minor, and it reported nothing on the clean file.

Add `shop` to the live command for a larger fixture, [a small shop](../bench/review-shop) with 14 files from three teams. It has 17 planted defects in logic, security, tests and consistency, and two of them can only be seen with code from another team. Two runs used `gemini-4-neon` with medium thinking through a coding assistant instead of the API, on December 22, 2026. Both sets of findings were checked by hand.

| Run | Requests | Planted defects found | Wrong findings on clean files |
|---|---:|---:|---:|
| 1 | 14 | 17 of 17 | 0 |
| 2, with follow-ups for full answers | 18 | 17 of 17 | 0 |

- No single pass found everything. In run 1 two reviews hit the limit of eight findings and left out real defects that other passes caught. In run 2 the follow-up to correctness returned five more.
- The second opinion confirmed every candidate in run 1. In run 2 it dropped 11 claims about missing tests. Those claims were true but didn't have to block, and dropped claims don't appear in the result. Neither run shows how well it catches wrong claims.
- Both runs found real problems that weren't planted, such as trusting the payment amount sent by the browser. Run 1 also caught a file meant to be clean that broke the fixture's error convention. That file is now fixed.
- After run 2, reviewers also got the types that other teams' functions return. That change is mock tested only.

These are common kinds of defects in a small change. They don't show what reviewers miss in larger or subtler ones.

## Pull request output

Set `pull_request` inside `execution` to turn a full delivery into a local Git branch and a pull request description:

```json
"execution": { "workspace": "app", "pull_request": { "branch": "swarm/cents" } }
```

`branch` is optional and defaults to `swarm/` plus the swarm ID. Repeat the setting on resume.

**Before the run,** the workspace must be in a Git repository inside the execution root, with no uncommitted or untracked files. The branch must not exist yet. Sparse checkouts aren't supported. The server records the current commit as the base.

**On delivery,** once every gate has passed, the server commits what is in the workspace to the new branch:

- Your checked-out branch, index and files stay as they are. Hooks don't run, commits aren't signed, and nothing is pushed.
- Each team gets one commit, in integration order. A file belongs to the last accepted task that changed it. Other changes, such as files from unlisted command output, go in a final commit.
- Only the final result was checked. Earlier commits may not build alone.
- Commits use your Git identity. Files your `.gitignore` covers are left out.

**The result** has a `pull_request` field with the branch, base, commits and title. The full delivery also has the `body`, in `final` for autonomous runs, in the `swarm_merge` result and at `swarm://{id}/final`. Summaries and `swarm_status` leave it out. The orchestrator may suggest a title and summary. The server writes the rest from its own records: accepted tasks, each check and who vouches for it, combined review findings and gaps, and known issues. Model text is escaped, so it can't add headings, mention people or close issues.

Read the branch, save `body` to a file, then push it and open the pull request yourself:

```bash
git push -u origin swarm/cents
gh pr create --head swarm/cents --title "Hold prices in cents" --body-file body.md
```

**If the branch can't be created,** the delivery still stands and `pull_request.problem` says why. Reasons include a base that moved, no changes, a protected file such as `.env`, a missing Git identity, or text that looks like a secret in a changed file. The message names the file and never shows the value. A test fixture with a fake key also counts. For a problem outside the files, such as the Git identity, fix it and call `swarm_merge` again with the same swarm ID. This works for autonomous runs too. After a restart, resume with the same `execution` settings first. If a file has to change, commit the work yourself, because the server only commits what the checks saw. It refuses a retry if it couldn't record the files at delivery, for example after a crash at that moment. A partial delivery never creates a branch.

The secret check only knows common formats. Read the diff before you push.

## Batched review

Autonomous leads review up to four tasks per call. Set `"limits": { "review_batch_size": 1 }` at initialization to review each task alone, or any number up to 4. The limit persists with the swarm. Manual review is unchanged.

A lead takes a snapshot of work already awaiting review without waiting to fill a batch. Only complete, public first attempts with no prior review share a prompt. Private work (including default-private swarms) stays isolated. Partial results, repeated executions and revisions get individual attention because their history may affect the verdict. Each batch includes the full deliverables, objectives, output specifications, acceptance criteria, envelope status, review history and, when execution is enabled, the last 30 tool records of the current attempt, as in single reviews. The prompt marks the context as untrusted. Sharing a prompt can still let one deliverable influence another verdict.

The router estimates the request including the system prompt and schema, allowing 2,048 tokens for output. The runtime shrinks the group until a route fits and the tasks take at most 40,000 characters together. A larger task gets its own review. With `different_family`, all candidates including fallbacks must qualify for every task. Every task also excludes its own authors.

Responses may arrive in any order. The runtime checks the entire set of task IDs and execution attempts before recording any verdict. Missing, duplicate, unknown and stale entries trigger decision retries. Each batch gets up to three admitted attempts. Exhausted invalid batches and interrupted attempts fall back to individual reviews with their usual three-attempt limit. Budget, cancellation, authority and call limits still apply. A batch admission covers local verdict recording. Specialist redispatches require separate admission. Single reviews retain their existing guard accounting.

The coordinator applies decisions individually, releasing queued dependants on acceptance before starting revisions. Each recorded review has its own event and checkpoint. The answer itself is never queued for replay. After a crash, accepted work stays accepted and remaining work is reviewed again.

### Live check

In December 2026, Gemini 4 Neon (medium) reviewed 16 small TypeScript tasks from one team, once singly and once in fours. Eight had a planted defect, such as a wrong time unit, a changed input array, a cached failure or a path check that a sibling folder passes.

| | Calls | Input tokens (characters / 4) | Defects caught | False alarms |
|---|---|---|---|---|
| Singles | 16 | 12,449 | 8 of 8 | 0 of 8 |
| Up to four | 4 | 5,581 | 8 of 8 | 0 of 8 |

This is one model, one trial and short files. Use single reviews when every change is subtle or risky.

### Optional quality check

This spends money. Configure one provider as in [the smoke runner](../scripts/provider-smoke.ts), for example with `OPENAI_API_KEY` and optionally `SMOKE_OPENAI_MODEL`. Run `npx --no-install tsx scripts/review-comparison.ts openai` (or select `anthropic`, `google` or `local`). Only review requests go to the provider. Each of the two runs uses the smoke limits of 12 logical admissions, 40,000 budgeted tokens and 2,048 output tokens per provider request. Provider retries can add round trips.

The script compares the first verdict on three fixed parcel notices, once singly and once together. The correct notice says 12 kg. A wrong number (21 kg) and a wrong unit (12 lb) should each receive revise or reject. Count missed defects and false rejections separately. The script refuses incomplete comparisons or a batch that fell back to singles. Repeat across models and trials before drawing conclusions. The automated test checks the harness with mocks only.

## Minimum gate trust

Pass `minimum_gate_trust` to `swarm_init` or a new `swarm_run_autonomous` to require at least one gate and apply a rule to every planned gate, including gates inherited from the profile.

- `executable` requires a server check on every gate.
- `executable_or_human` also permits a gate with `requires_human: true` and no check. The client supplies the decision. Configured approver keys require a valid signature.

A gate with both requirements still needs both. `swarm_validate_plan` reports incompatible gates. The runtime checks actual evidence again for full and partial delivery. A plan with ordinary assertion gates needs qualifying checks or human approval requirements added to those gates. Omitting the policy preserves the existing rules.

## Resume after a restart

Repeat the exact value on `swarm_resume`. The server refuses if it differs from the checkpoint, so removing or weakening the policy in the file is caught as long as you always pass it. Someone who can edit the checkpoint can change other state too, so protect the checkpoint directory.


Pass the same `execution` settings to `swarm_resume` again. The server doesn't trust the copy in the checkpoint file, because anyone who can edit that file could widen it. Until you do, the swarm can't dispatch work or pass its checks. If the plan in the checkpoint no longer contains your required gates, the resume is refused.

## What gets recorded

`swarm://{id}/log` includes a `tool_log` with every call, its result, duration and exit code. File contents appear only as a size and hash. Team leads see the same record when they review a task.

## Limits

- Shared mode has one command queue and one set of files. Retries in that mode see earlier edits.
- CPU, memory and network limits need a [container](#run-commands-in-a-container).
- A command that leaves a process running fails, and its workspace stays locked until you stop that process and restart the server. On Windows, the server can't detect a leftover process that has also closed its output.
- Automated tests use mock models and stubbed provider responses. Tool use has been tried live only with `gemini-4-neon`, in the [small swarm](communication.md#live-runs) and earlier checks.

### Output limits

Command results include the last 32 KiB after redaction. The server keeps about the last 1 MiB in memory while a command runs, and `output_bytes` reports the full size. File search redacts before splitting lines, and artifact reads paginate the redacted JSON.

### Suite reports

Add this gate to `execution.required_gates`. The operator config must define the command. Autonomous plans must preserve its ID and check exactly.

```json
{"gate_id":"suite","owner":"orchestrator","criteria":["Regression tests"],
 "check":{"type":"command","command":"test","report":{"path":"results.xml","format":"junit","min_passed":10,"max_skipped":2}}}
```

The command must exit successfully. Counts and thresholds are nonnegative integers. Failures default to a maximum of zero, skipped tests have no default ceiling. Zero total tests always fails. Evidence includes counts and up to five redacted failure names (160 characters each).

- `junit` counts named testcase elements under testsuite, including nested suites. Testcases directly under testsuites count too, as in the output of `node --test --test-reporter=junit`. A test with any failure or error counts as one failure. Use skipped for a skip. Suite totals are ignored. The streaming saxes parser checks XML nesting and syntax without a hand-written XML grammar. Standard escapes such as `&amp;` work. DTDs and custom entities are rejected.
- `json` accepts `{"passed":10,"failures":1,"skipped":0,"failing_tests":["example"]}`. Only the names are optional. These disjoint counts are easy to emit from a wrapper without depending on a specific test framework.

Write a regular UTF-8 file inside the workspace (2 MiB limit) on each invocation. A missing file, unchanged modification time or timestamp before command start fails closed, including on coarse clocks. Keep output deterministic when combining commands because workspace changes trigger repeat passes. Use a trusted runner and exclusive workspace. Modification times detect leftover files but cannot defend against another writer or a command that touches a cached report.

### Rubric gates

Add a gate to the plan or profile acceptance gates. Profile rubrics must be preserved exactly. Keep human approvals and executable checks in separate gates.

```json
{"gate_id":"copy","owner":"orchestrator","criteria":["Review the article"],
 "rubric":[{"name":"States the deadline"},{"name":"Clarity","max":5,"threshold":4}]}
```

Use 1-32 distinct names. A boolean must be true. Scores are integers from zero to a positive maximum, with an inclusive threshold in that range. Every criterion needs a nonblank reason. The runtime matches by name and requires all criteria to pass.

Before integration, the autonomous orchestrator makes a separate judgment for each rubric on accepted deliverables (only the named teams if scoped). No accepted work fails the rubric. The judge sees the work as untrusted data. All of that work goes into one prompt, so scope rubrics to teams in large runs. If no model has room for it, the run stops with an error. Calls use the shared guard and budget. Any private task requires private routing. With `different_family`, one eligible judge must be independent of every author across those tasks. If no such judge is available the run pauses. A malformed answer, including unknown, missing or repeated criteria, gets up to three attempts total. Exhaustion fails the gate. The runtime checkpoints the result for unchanged work and ignores integration claims about that rubric. Without rubrics there are no judge calls.

For manual `swarm_merge`, include this entry in `gate_results`. A false overall flag vetoes a pass. A true flag alone cannot pass.

```json
{"gate_id":"copy","passed":true,"scores":[
  {"name":"States the deadline","value":true,"reason":"The opening gives the date."},
  {"name":"Clarity","value":4,"reason":"The instructions follow the order of the form."}]}
```

Autonomous results carry `model_asserted` and manual results carry `host_asserted`. Neither qualifies for either minimum trust policy. Reasons are redacted and limited to 500 characters. A judgment can be wrong even when its format is valid.

### Compare old and new behaviour

Run `node docs/examples/compare/compare.mjs` from the repository root. The [driver](examples/compare/compare.mjs) compares two word splitters on the same five strings. A mismatch or uncaught error exits nonzero. Matching these fixtures says nothing about other inputs.

For a required comparison, put the example checkout at `/work/project`. In the operator config set an absolute execution root and a fixed command (substitute your own absolute root and Node executable).

```json
{"execution":{"root":"/work","commands":{"compare":{"argv":["/usr/bin/node","docs/examples/compare/compare.mjs"],"timeout_ms":20000}}}}
```

Pass this fragment to `swarm_init` or autonomous initialization. Use the same execution settings on resume.

```json
{"execution":{"workspace":"project","required_gates":[
  {"gate_id":"parity","owner":"orchestrator","criteria":["Same words on every fixture"],
   "check":{"type":"command","command":"compare"}}
]}}
```

For your own migration, pin the old version, protect the driver and fixtures from edits and change the candidate import to the new build. Isolate versions in separate processes if they mutate shared state. Fix clocks and seeds when needed. Review intentional differences explicitly. Both versions execute with command permissions, so use a disposable sandbox for untrusted code.
