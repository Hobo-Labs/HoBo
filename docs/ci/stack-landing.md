---
type: CI Runbook
title: "Land a stack through the merge queue"
description: "What pnpm run stack:land checks before it asks GitHub to merge or queue a stack, and what each refusal means."
tags: [hobo, ci, github, merge-queue, runbook]
---

# Land a stack through the merge queue

`pnpm run stack:land` (`scripts/dev/land-stacks.mts`) previews each open stack;
`pnpm run stack:land -- --apply` asks GitHub to land it. It lists the open pull
requests, plans each stack from its `main`-based bottom up to the first draft,
folds the ready layers into that bottom pull request and asks GitHub to queue
it (`PUT pulls/<n>/merge-async`, `sha` set to its head). GitHub builds the merge
group from the head it holds for that pull request.

## `main` is squash-only

The `main` ruleset requires linear history, allows only squash merges and
squashes in the merge queue. `.github/rulesets/main.json` records it, and
`pnpm run ruleset:check` names any of those settings that differ on GitHub, and
reports when the repository settings stop allowing the merge commits that fold
the layers.

The layers still fold with merge commits, which the repository settings allow,
so `lint:pr-scope` can check each layer as one package. GitHub answers
`PUT pulls/<n>/merge` on a stacked pull request with HTTP 403 "Merging stacked
PRs via this endpoint is not supported", so `stack:land` never calls it. For
each layer, top down, it builds the merge commit with git, signs it off, pushes
it to the branch below and waits for GitHub to mark the layer merged. The queue
then squashes the bottom pull request, which holds every layer, into one commit
on `main`.

If the repository settings stop allowing merge commits, `stack:land` asks
GitHub to merge the top ready layer with its stack instead, through the same
`merge-async` request. When GitHub then answers that a layer is not a
descendant of the one below it, `stack:land` lands the layers under it first,
and that layer becomes the bottom of the remaining stack.

## Every layer is landed at its branch tip

GitHub's pull request record can lag a push by a few seconds. A `sha` taken from
that record matches it, so GitHub accepts the request, and the merge group is
built from the commit before the push. The push itself does not take the entry
out of the queue when GitHub handled it before the entry existed. On
2026-12-19 PR #5792 was queued at 12:29:13Z, one second after a push at
12:29:12Z moved its branch from `5740a32158` to `f5dd19bfe2`; its merge group
`a18022b718` carried the tree of `5740a32158` merged onto `main` and lacked the
pushed fix.

Before anything else, `stack:land` reads the open `main red:` issues
([CI health monitor](health-monitor.md#main-red)). When the stack changes a
file a red test lives in and another open pull request already changes it,
it queues nothing and names that pull request.

Before each request, `stack:land` fetches every layer it would land
(`git ls-remote <repo> refs/heads/<branch>`, then a fetch of that commit) and
compares the branch tip with the head GitHub reports. It never reads or writes
`FETCH_HEAD`, so another fetch in the same checkout cannot change the result. When one differs it sends nothing for that stack and
reports:

```text
#5792: refused: GitHub has not caught up with the branch; run again once it shows the push
  #5792 is at f5dd19bfe2 on hobo-1227/secrets-bitwarden-pact, but GitHub reports 5740a32158
```

Run the same command again once `gh api repos/<owner>/<repo>/pulls/<n> --jq
.head.sha` shows the pushed commit. Nothing on the branch needs to change. A
push after the check is still GitHub's to handle: the request carries the
checked head, so GitHub refuses it or takes the entry out of the queue.

## When to turn auto-merge on

Turn auto-merge on only after the HoBo CI Fabric run for the pushed commit
exists. Queued a second after a push, a pull request can enter the queue on a
head that never gets a run. Check with
`gh api "repos/{owner}/{repo}/actions/workflows/hobo-ci.yml/runs?head_sha=<sha>&event=pull_request" --jq .total_count`.
`stack:land` needs no separate check: it queues only a head whose newest run
passed, and names that commit in the request. The merge group
[checks the gate again](lanes.md) on every path.

## When a stack has fallen behind

Before each landing request or method retry, `stack:land` fetches the tip of
`main` and checks every layer in that request. A refreshed top layer can hide a
stale lower one. The same check runs against a shorter stack when GitHub asks
for the lower layers first.

A layer merge into the branch below it does not reach `main`, so it does not
wait for `main`. The check runs on the bottom pull request once it holds every
layer. Refresh that one pull request from `main` instead of the whole stack.

The command checks for duplicate fixes before every push and queue request.
For each exact layer head it requires the latest matching HoBo CI Fabric
pull request run to be complete and successful. It reads the workflow run
number and verifies the workflow, repository, PR number and commit. A missing
run or incomplete listing stops the attempt. A layer merge changes the head
of the layer below it. Only the exact commit the command just pushed can
replace the planned head during this attempt. When a layer merge leaves the
exact tree the merged layer passed with, that pass covers the new head for the
next layer merge. When the tree changes, wait for the new checks before
retrying. The bottom pull request always needs its own passing run at its final
head before it is queued. A terminal failure or refusal sets a nonzero exit status. A retry
that succeeds can still complete the operation.

For each head, `scripts/ci/stale-base.mts` finds its single best common
ancestor with the base using `git merge-base --all`. It compares the two file
lists from that ancestor, keeping both sides of renames. If a lower layer has
already landed as a squash, an inherited file identical in the head and base
does not count as an edit by the upper layer. It reads the
workspace definition and package paths from the base tree. A package that only
the pull request's tree holds is one it adds, and counts as a change to that
package. For a changed root
`package.json`, `turbo.json` or toolchain pin it reads both versions from Git at
fixed commits and classifies the edit with `affectedLanes`, the same function
that selects package lanes. A root script or root task edit is therefore not
workspace-wide, a task edit that names a package counts as a change to that
package, and content that cannot be read or parsed counts as workspace-wide.
An added root `workspace:*` devDependency counts as a change to each package
that names the linked package outside Markdown without declaring it, because
only such a package can start resolving it through the root. An added root
`imports` name changes no package, because a package resolves `#` names through
its own manifest. Both stay workspace-wide when the linked package has a `bin`,
when an `imports` name changed, was removed or contains `*`, or when anything
else in the manifest changes. Removing an unused `imports` name therefore
makes every other open pull request that changes a package stale. Leave the name
in place in a pull request that has another purpose.

A `pnpm-lock.yaml` or `pnpm-workspace.yaml` edit counts as a change to each
package whose resolved dependencies it changes, whether or not the pull request
also edits package files. `scripts/ci/locked-dependencies.mts` makes that
comparison for lane selection too. A workspace setting outside the resolutions,
a changed root dependency that has a command and a lockfile that cannot be
compared all count as workspace-wide.

The merge-group checkout omits file contents, so the check fetches the few it
needs by commit and path.

### Overlaps the merge group validates

An overlap is a package both sides changed, or a workspace-wide input on one
side while the other changed any package. Neither refuses the change. The merge
group validates it, and `stack:land` queues it without waiting. The group plans
the lanes a refreshed pull request would run, `pr-affected`, `pr-offpath`,
pricing, emulators and live data stores included, against the queue base and
on the exact merged tree. That covers every package and dependent a refresh
would select. It also plans the lanes that run only in the queue, such as
`typecheck-dependents`. There is one exception. A lane declared `"verdict": "outside"` has a
result that a live service, an advisory feed or pull request metadata can change
while the tree stays the same. It runs on the pull request and never in a merge
group, so nothing outside the tree can evict a good change. Planning fails when
a lane that runs on pull requests but not in merge groups declares neither
`tree` nor `outside`.

The lane runner checks a `tree` declaration while the lane runs.
`scripts/ci/outside-network.mts` records each connection that the lane's own
Node programs and Vitest runs open to another machine, whichever import or
package test opened it. On a pull request the lane then fails and names the host
and the file. Containers on the runner's own Docker bridge networks count as
local. A merge group only warns, so the check cannot evict a change. A
host that serves content checked against a pinned digest is listed in the lane's
`downloads`. The root Vitest config downloads the pinned wasmtime on a runner
whose cache is empty, so each `tree` lane that uses that config lists
`github.com` and `release-assets.githubusercontent.com`. The check does not see tests replayed from the build cache, programs
that are not Node, calls sent through a local proxy, or processes started with
`NODE_OPTIONS` cleared. `scripts/test/ci-lanes.test.ts` also refuses a `tree` lane whose script names a
host that `downloads` leaves out.

A pull request that changes a workspace-wide input runs the full
plan. When only the base changed one, the pull request's own packages and their
dependents run against it, as they would after a refresh. It looks up no pull request checkpoint, so earlier
evidence cannot replace a lane.

`merge-group-head.mts` writes the answer as the `refresh` output, and each
planning step reads it as `HOBO_CI_QUEUE_REFRESH`. A merge group without that
answer fails instead of planning the shorter lane set. The run shows a
"Validating as a refreshed pull request" notice that names the overlap.

No package or input needs its own limit. In 300 pull request runs up to 2026-12-23 the
longest validation job took 10.5 minutes for a change to `apps/cli` alone, 12.7
for `ci/core` and 25.8 for `core/kernel`. In 76 successful runs that changed
root configuration or the lockfile, it took 10.1 minutes at the median, 20.1 at
p90 and 31.0 at most. The whole run took 20.9, 30.1 and 45.8. The job limit is
40 minutes and the queue waits 45. Entries behind a validated one wait for it. A run that passes
either limit fails and leaves the queue, as a refusal did.

### Overlaps outside packages

Two kinds of overlap reach every tracked file and do not stop the attempt. The
merge group checks the merged tree instead, in the `pr-gate-validation` lane and
before any checkpoint reuse:

- An edit to a [whole-tree test](../../scripts/lib/repo-scan-tests.ts) can
  conflict with any other change. For example, #6292 changed an allowance in
  `test/fixture-paths-at-root.test.ts` while #6280 removed the literal it
  covered. `scripts/ci/repo-scan.mts` runs every listed test in about two
  seconds and fails when one fails, is missing or cannot start.
- An edit to a lint engine, its rules, its root configuration (`biome.json`
  included) or a root `lint*` script can reject a file the other side added.
  `pnpm run lint:all` lints the whole merged tree. With the main branch's cache
  it takes about 8 seconds on four CPUs. After a rule change nothing is cached,
  and it takes about 22 seconds on four CPUs and 44 on two. A package's own `biome.jsonc` falls under the
  package comparison above.

The lane also runs [every check that reads the whole repository](lanes.md#checks-that-read-the-whole-repository)
on the merged tree when it reuses the pull request's result.

### What still stops the attempt

A change that Git cannot merge into the queue base leaves the queue. A shallow checkout, missing objects or several best common ancestors also
stop the attempt. Restore full history before retrying. For a conflict, merge
the latest `main` into the affected branch, update each dependent layer and let
the required checks pass again. Keep all required approvals current. A green
rerun alone does not change the ancestry. If the conflict is with an earlier
queue entry, wait for it to land before updating from `main`.

The [merge-group head check](lanes.md) repeats the comparison on the actual
queue base, including earlier entries, even when GitHub enqueued the change
directly. This guard names the overlap to validate. Git history cannot tell which
base a CI run tested. Ordinary validation, approvals and merge queue rules
still apply.

## Proof

`scripts/test/land-stacks.test.ts` holds the PR #5792 case as a fixed input and
a fast-check property over generated stacks, drafts, merge methods, layer
limits and moved branches: every layer of every land request is at its branch
tip, and a stack with no moved branch is still landed. It also lands a
three-layer stack through a recorded GitHub that enforces the committed ruleset
and answers the synchronous merge endpoint with the 403 above. The property's
negative control runs the same property with the head taken only from GitHub's
pull request record, as the script did before, and requires a counterexample.
Run it with `node --test scripts/test/land-stacks.test.ts`. No TLA+ model
covers the merge queue; the property is the gate.

`scripts/test/merge-group-head.test.ts` merges generated base and pull request
changes, workspace-wide ones included, with git. Each group with an overlap must
plan the same lanes as the same pull request freshly merged onto the queue
base, apart from lanes declared `"verdict": "outside"`. Two negative controls drop the shared packages and the workspace-wide
inputs from the check, and both must fail.

Run `node --test scripts/test/stale-base.test.ts scripts/test/merge-group-head.test.ts scripts/test/land-stacks.test.ts scripts/test/repo-scan.test.ts`
to check the drift rules, overlap validation, squash and merge groups, stack retries and the
whole-tree tests on a merged tree offline.
