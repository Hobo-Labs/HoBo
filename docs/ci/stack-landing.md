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

Before anything else, `stack:land` reads the open `main red:` issues
([CI health monitor](health-monitor.md#main-red)). When the stack changes a
file a red test lives in and another open pull request already changes it,
it queues nothing and names that pull request.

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

## Proof

`scripts/test/land-stacks.test.ts` holds the PR #5792 case as a fixed input and
a fast-check property over generated stacks, drafts, merge methods, layer
limits and moved branches: every layer of every land request is at its branch
tip, and a stack with no moved branch is still landed. Its negative control
runs the same property with the head taken only from GitHub's pull request
record, as the script did before, and requires a counterexample. Run it with
`node --test scripts/test/land-stacks.test.ts`. No TLA+ model covers the merge
queue; the property is the gate.
