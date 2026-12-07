---
type: Maintenance Note
title: "CI lanes"
description: "How pull-request and merge-group checks run as lanes packed into a few bucket jobs."
tags: [hobo, ci, lanes, performance]
---

# CI lanes

Every check a pull request or merge group needs is a **lane**: `scripts/ci/lanes/<id>.sh`
plus `scripts/ci/lanes/<id>.json`. `scripts/ci/ci-lanes.mts` plans, runs and gates them.

- **Plan** (`ci-lanes.mts plan`): drops lanes for other events, lanes whose `paths` no changed
  file matches, lanes a verified signed local run covers (`jobs`), and lanes whose optional
  `<id>.scope.sh` exits 78. A scope script runs before any bucket exists, with node but no
  `node_modules`; it may print `shards=[…]` to choose shards. With no known base every lane is
  planned. The rest are packed (first-fit decreasing on `seconds`) into as few standard buckets
  as keep each bucket's lane time within `--target-seconds` (default `LANE_BUDGET_SECONDS`, 480:
  the ten-minute `RUN_LIMIT_SECONDS` less two minutes of bucket setup), up to `--max-buckets`
  (default 12). A small change stays in one bucket; a wide one fans out instead of stacking serial
  Turbo lanes. The plan warns about any bucket still over budget, which names a lane that is too
  slow on its own. Standard buckets hold `contents: read` and `packages: read`; a lane that
  needs more goes into one extra privileged job whose permissions are the widest each such lane
  asked for. Each bucket carries the `runner` its job runs on, taken from the route job's answers
  (`--runner` and `--docker-runner`, the route step's `runner` and `docker_runner`): a bucket
  with a lane that sets `needs.docker` gets the Docker runner, which is never a label the
  Docker-less local pool serves, and the rest get the run's runner. The bucket jobs run on
  `${{ matrix.bucket.runner }}` and `${{ fromJSON(needs.route.outputs.lanes-privileged)[0].runner }}`
  and choose nothing themselves.
- **Run** (`ci-lanes.mts run --lanes=a,b:0`): a bucket job checks out, runs preflight (tools are
  the union the lanes ask for), restores the Turbo cache and installs once, then runs its lanes:
  non-Turbo lanes concurrently, `turbo: true` lanes one at a time in file order. Each lane gets a
  private `LANE_TMP` and `LANE_ARTIFACTS`. Exit 78 means "not needed for this diff".
- **Gate** (`pr-gate`, the required `PR impact gate`): GitHub-hosted, no repository code. It
  fails unless the route job succeeded and every planned bucket job succeeded (a bucket job fails
  when any of its lanes fails), then reports its own result under the required check names the
  lanes replaced (`CI runner image (mise oci)`, `CI fabric contract guard`, `Secret scan`,
  `artifact signing and install verification`, `hobo dev cold loop (offline <=60s)`).

Only `hobo-ci.yml` runs on `pull_request` and `merge_group`: the route job plans the lanes, then
`lanes` (a matrix of buckets sized to the ten-minute budget, one for most changes),
`lanes-privileged` (only when a lane needs more than read access) and `pr-gate` run: three jobs
for a typical change, more only when the lane time would otherwise pass ten minutes. The sidecar workflows (actions lock, pricing,
pricing release, ts-autocode release, fleet enrollment, dev environment smoke, examples, the
release PR checks) keep only their push, tag, schedule and dispatch triggers; their PR checks are
lanes. The lane jobs use the Turbo cache without the stored Turbo token, like merge groups and
fork pull requests already did.

A lane script must not repeat checkout, preflight, Turbo cache, pnpm store or install, must not
touch git state or `$GITHUB_OUTPUT`/`$GITHUB_ENV`, and must keep its own scope check.
