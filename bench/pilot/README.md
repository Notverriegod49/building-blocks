# Pilot: one agent or a swarm?

Three coding tasks that split into six independent modules each, which is the kind of work a swarm should be good at. If one agent does as well here for fewer tokens, a swarm isn't worth it for tasks of this size.

| Task | Work | Hidden cases |
|---|---|---:|
| `parsers` | Implement six small parsers from their specifications | 95 |
| `migration` | Move six modules from a callback API to a promise API that also differs in paging, money, dates and missing records | 35 |
| `bugs` | Find and fix the planted bugs in six modules | 64 |

**No live results yet.** The tests use mock models.

## Run it

It uses the `claude_code` provider and your Claude plan's allowance.

```bash
npx --no-install tsx scripts/pilot.ts                                       # shows the plan, runs nothing
npx --no-install tsx scripts/pilot.ts --live --out pilot.jsonl --task bugs  # one run of each setup
npx --no-install tsx scripts/pilot.ts --live --out pilot.jsonl              # adds the other two tasks
npx --no-install tsx scripts/pilot.ts --live --out pilot.jsonl --repeats 2  # adds a second run of everything
```

- `--model` defaults to `sonnet` and `--effort` to `medium`. `--setup single` or `--setup swarm` runs only one side.
- Finished runs in the `--out` file are skipped. A file only takes runs with the same settings, Claude Code version and commit.
- Before a live run the script checks that Claude Code is signed in with a Claude plan, and refuses API billing. It can't see whether extra usage is turned on for your plan. Turn that off if you don't want to pay once the allowance runs out.
- Each run stops taking new calls at 600,000 tokens, including cached ones, or 80 calls. Change this with `--tokens` and `--calls`. Calls already running can pass the token limit, because Claude Code can't cap a reply.
- If the plan's limit or the sign-in ends a run, that run doesn't count and the pilot stops. Use the same command later to continue.

Agents write code and the test command runs it on your computer, without your API keys in its environment but with your user's file access.

## What is the same, and what isn't

Both setups get the same model, request, workspace tools, limits and basic test command, and at most three tries at passing it. The single agent works in one conversation. The swarm is an autonomous `code_change` run with the server's default staffing and reviews. Combined code review is off, as it is by default.

The single agent keeps its conversation when a failed call is retried. A swarm specialist starts its task again. The swarm's planner sees a token budget ten times the real limit, and gets no warning near the limit, because its own budget would stop it earlier than the single agent. The single agent isn't told its limit.

A run succeeds when it finishes and every hidden case passes. For the swarm, finishing means it delivered. Agents never see the hidden tests, but every case follows from the comments, `client.mjs` or the old code. A run that a limit stops before it finishes counts as a failure, even if its code is right. The result file also has the share of cases passed, tokens, calls, time and the final code.

## Limits

Three tasks and a few repeats can only show large differences. The modules are small, so nothing here shows what happens when a job no longer fits one agent's context. Times depend on how busy the service is.
