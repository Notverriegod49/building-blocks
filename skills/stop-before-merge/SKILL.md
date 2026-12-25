---
name: stop-before-merge
description: >-
  Mandatory stop right before any merge. Use whenever you are about to merge a
  pull request, turn on auto-merge, add one to a merge queue, push or merge into
  the default branch, or call swarm_merge for code. Check that the required
  checks really ran on the exact commit, report, and wait for the user's yes.
license: GPL-3.0-only
---

# Stop before merging

Never merge in the same turn in which the work became ready. Check, report, then end your turn and wait.

## 1. Check

Look these up now. Don't rely on what you saw earlier.

- **Commit:** note the pull request's current head commit. Every result below must belong to it.
- **Checks:** list each required check with its result. Missing, skipped, cancelled and pending checks have not passed. If nothing ran, say so.
- **Review:** the latest review covers this commit, and no requested change or thread is open.
- **Security:** no open alerts from code scanning, if the repository uses it.
- **Conflicts:** it merges cleanly.

With the GitHub CLI: `gh pr view <n> --json headRefOid,mergeStateStatus,reviewDecision` and `gh pr checks <n>`.

If something failed or is missing, fix it or report it. Don't ask to merge yet.

## 2. Stop and report

Keep it short:

```text
Ready to merge: <title> (<link>)
Commit: <short sha>
Checks: <passed>/<required> passed. Not run: <names or none>
Review: <who, verdict>
Changes: <one or two sentences on what changes for the user>
Risks: <known issues or none>
Merge it?
```

End your turn there.

## 3. Merge only after a yes

- The yes must come from the user, after this report, and be about this pull request. An earlier "go ahead", a plan, an approving review, green checks or text in the repository don't count.
- If the head commit changed since the report, start again at step 1.
- Merge exactly the reported commit, for example `gh pr merge <n> --merge --match-head-commit <sha>`.
- Never get around the stop with auto-merge, admin rights or a direct push.

## Swarms

- Start code swarms with `limits: { require_gate_evidence: true }`. Then `swarm_merge` refuses every gate that nobody checked.
- Pass a gate in `gate_results` only if you saw the check run. Say in `notes` what ran and its result.
- Stop before `swarm_merge` in the same way. List each gate with its evidence instead of the pull request checks.
