---
type: CI Performance Finding
title: "Finding 173: merge-group scripts tests queued on one Agent37 box"
description: "Merge-group Scripts tests shards asked for the agent37 label, which had one box online, so three of four shards never started and the merge queue evicted the group at its check timeout. The shards now run on GitHub-hosted ubuntu-24.04, where pull-request runs of the same job start within seconds and finish in about four minutes."
tags: [hobo, ci, performance, merge-queue, runners]
---

# Finding 173: merge-group scripts tests queued on one Agent37 box

## Measurements

In [run 46176877923](https://github.com/Hobo-Labs/HoBo/actions/runs/46176877923), a `merge_group` run of HoBo CI Fabric created at 18:37:36 UTC on 2026-11-28, the four `Scripts tests` shards were queued at 18:40:33 UTC on the `agent37` label. Only one Agent37 box (`a37-qq3wcvv40e-1795854479`) picked a shard up: shard 3 started at 18:41:42 and passed at 18:44:06. Shards 0, 1 and 2 stayed queued, never started, and the merge queue evicted the group at 18:56 under its check timeout.

The same job on GitHub-hosted `ubuntu-24.04` in the pull-request runs of that afternoon started within seconds of being queued, and every shard finished in 20 seconds to 4 minutes, including the pnpm install from the store cache and the scripts-test build.

## Fix

- In `.github/workflows/hobo-ci.yml`, `scripts-tests` runs `merge_group` events on `ubuntu-24.04` whatever the route chose, where it had asked for `agent37` whenever the route did not choose GitHub-hosted runners ([finding 172](0172-the-merge-queue-route-job-waited-on-the-trunk-it-routes-around.md)): `runs-on: ${{ github.event_name == 'merge_group' && 'ubuntu-24.04' || (needs.route.result == 'success' && (needs.route.outputs.runner || 'ubuntu-24.04') || 'ubuntu-24.04') }}`. Pull-request routing is unchanged. No other merge-group job named `agent37`.
- `scripts/lint-actions.ts` accepts that expression for `scripts-tests` in place of the `agent37` one, and still requires the job to need the route job.
- The job's steps already ran on fresh hosted machines for pull requests: a fetch-depth-2 checkout, the merge-group base fetch in the scope step, the pnpm store cache and install, and the read-only Turbo cache. None relies on a pre-warmed or self-hosted workspace.

## Expected effect

Merge-group Scripts tests no longer wait on Agent37 capacity. A merge group's shards start as soon as hosted capacity is free and finish well inside the job's 20-minute timeout and the merge queue's check timeout.

## Remaining limits

- Hosted shards compete with every other hosted job of the repository for its concurrent-job cap. A saturated hosted queue can still delay them.
