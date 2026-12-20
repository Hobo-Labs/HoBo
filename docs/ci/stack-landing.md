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
and asks GitHub to merge the top ready layer with the layers below it
(`PUT pulls/<n>/merge-async`, `sha` set to that layer's head). The `main`-based
pull request enters the merge queue, and GitHub builds its merge group from the
head it holds for that pull request.

## Every layer is landed at its branch tip

GitHub's pull request record can lag a push by a few seconds. A `sha` taken from
that record matches it, so GitHub accepts the request, and the merge group is
built from the commit before the push. The push itself does not take the entry
out of the queue when GitHub handled it before the entry existed. On
2026-12-19 PR #5792 was queued at 12:29:13Z, one second after a push at
12:29:12Z moved its branch from `5740a32158` to `f5dd19bfe2`; its merge group
`a18022b718` carried the tree of `5740a32158` merged onto `main` and lacked the
pushed fix.

Before each request, `stack:land` fetches every layer it would land
(`git fetch <repo> refs/heads/<branch>`) and compares the branch tip with the
head GitHub reports. When one differs it sends nothing for that stack and
reports:

```text
#5792: refused: GitHub has not caught up with the branch; run again once it shows the push
  #5792 is at f5dd19bfe2 on hobo-1227/secrets-bitwarden-pact, but GitHub reports 5740a32158
```

Run the same command again once `gh api repos/<owner>/<repo>/pulls/<n> --jq
.head.sha` shows the pushed commit. Nothing on the branch needs to change. A
push after the check is still GitHub's to handle: the request carries the
checked head, so GitHub refuses it or takes the entry out of the queue.

## A pull request whose checks ran on an older main

The merge group tests a pull request on the current `main`, but only runs the
lanes that pull request selects. If `main` has since changed a package the pull
request also changes, or a workspace-wide input, the group can fail where the
pull request passed. The same happens when one side changes the lint rules or
their configuration (`oxlint.config.ts`, `biome.json`, `tools/oxlint/`) and the
other changes linted files. Every entry behind it is then rebuilt. When a lint rule lands, older
code it flags fails `lint:slop` in every merge group that carries that code.

Before each request, `stack:land` checks the stack:

1. It reads the newest passing HoBo CI Fabric run for the top layer's head.
2. It takes the `main` commit that run was created on
   (`git rev-list -1 --first-parent --before=<created_at> origin/main`).
3. It compares what `main` changed since then with what the stack changes
   (`scripts/ci/stale-base.mts`, through `affected-lanes.mts`). It compares
   only the affected packages.

A guard test that scans every tracked file (`scripts/lib/repo-scan-tests.ts`)
is stale against any change: a stack that changes one is refused when `main`
changed any file since its checks ran, and the reverse. On 2026-12-20 #6292
edited the allowance list in `test/fixture-paths-at-root.test.ts` while #6280
removed the literal one allowance named, and `main` went red. The packages of
the two diffs did not overlap.

When they overlap, it sends nothing for that stack and reports:

```text
#7: refused: its checks ran on main at <tested>, and main is now <tip>; merge origin/main into <branch> and let its checks pass again
  main changed packages/internal/ci/core, which it also changes
```

A head with no passing run is refused the same way.

`stack:land` does not see a pull request queued through GitHub auto-merge, so
the `stale-base` lane (`scripts/ci/lanes/stale-base.*`) runs the same
comparison in every merge group, inside the required PR impact gate. It reads
the newest passing pull request run for the group's pull request head
(`HEAD^2`), takes the `main` commit that run started on, and compares what
changed from there to the group base with what the group adds. A stale group
fails with `stale base: … merge origin/main and re-run` and the reasons above.
A group that adds nothing is not checked. To run the comparison by hand:

```bash
node scripts/ci/stale-base.mts --head=<sha> --tested-base=<sha> --main=<sha>
```

## Proof

`scripts/test/land-stacks.test.ts` holds the PR #5792 case as a fixed input and
a fast-check property over generated stacks, drafts, merge methods, layer
limits and moved branches: every layer of every land request is at its branch
tip, and a stack with no moved branch is still landed. Its negative control
runs the same property with the head taken only from GitHub's pull request
record, as the script did before, and requires a counterexample. Run it with
`node --test scripts/test/land-stacks.test.ts`. No TLA+ model covers the merge
queue; the property is the gate. `scripts/test/stale-base.test.ts` holds the
stale-base rules, each with a negative control in which `main` changed only
unrelated packages, and checks that `stack:land` queues nothing for a stale
stack. Run it with `node --test scripts/test/stale-base.test.ts`.
