---
type: CI Performance Finding
title: "Finding 175: the merge-group plan job waited on the trunk past the check timeout"
description: "A merge group that reused its pull request's CI still ran PR impact plan on hobo-trunk, where job setup and checkout took over five minutes, so the required PR impact gate never reported inside the merge queue's five-minute check timeout. The plan job now runs merge_group events on GitHub-hosted ubuntu-24.04, where the same job takes about thirty seconds."
tags: [hobo, ci, performance, merge-queue, runners]
---

# Finding 175: the merge-group plan job waited on the trunk past the check timeout

## Measurements

In [run 46215093098](https://github.com/Hobo-Labs/HoBo/actions/runs/46215093098), a `merge_group` run of HoBo CI Fabric for a pull request whose green PR Fabric run was reused ([finding 156](0156-merge-queue-tree-reuse.md)), Route runners finished at 02:18:23 UTC on 2026-11-29. Every required merge-only check was skipped at 02:18:23. PR impact plan was routed to `hobo-trunk`. It started at 02:19:10, spent until 02:21:26 in job setup, and was still in `actions/checkout` at 02:24:13, when the queue removed the group under its five-minute check timeout. PR impact gate, the one required check left, waits on the plan and never reported.

The same job on GitHub-hosted `ubuntu-24.04` in that pull request's PR Fabric run ([run 46213151127](https://github.com/Hobo-Labs/HoBo/actions/runs/46213151127)) ran from 01:54:15 to 01:54:47.

## Fix

- In `.github/workflows/hobo-ci.yml`, `pr_gate_plan` runs `merge_group` events on `ubuntu-24.04` whatever the route chose, with the expression [finding 173](0173-merge-group-scripts-tests-queued-on-one-agent37-box.md) uses for `scripts-tests`. Pull-request routing is unchanged.
- `scripts/lint-actions.ts` accepts that expression for `pr_gate_plan` too, and still requires the job to need the route job.
- The plan still runs for a reused group, and the gate still requires its result.

## Expected effect

A reused merge group reports PR impact gate after Route runners, one hosted plan job, and the hosted gate, about two to three minutes in all, inside the five-minute check timeout.

## Remaining limits

- Route runners itself took 52 seconds in that run. A slow hosted queue can still push a reused group past five minutes.
- A merge group that does not reuse PR CI still runs its validation and shards on the routed runners and does not fit in five minutes.
