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
  planned. The rest are packed (first-fit decreasing on `seconds`) into at most `--max-buckets`
  standard buckets; every `privileged` lane goes into one extra job whose permissions are the
  widest each of them asked for.
- **Run** (`ci-lanes.mts run --lanes=a,b:0`): a bucket job checks out, runs preflight (tools are
  the union the lanes ask for), restores the Turbo cache and installs once, then runs its lanes:
  non-Turbo lanes concurrently, `turbo: true` lanes one at a time in file order. Each lane gets a
  private `LANE_TMP` and `LANE_ARTIFACTS`. Exit 78 means "not needed for this diff".
- **Gate** (`ci-lanes.mts gate`): fails unless every planned lane passed or reported not needed,
  and maps lane results onto the legacy required check names (a lane's `name`).

A lane script must not repeat checkout, preflight, Turbo cache, pnpm store or install, must not
touch git state or `$GITHUB_OUTPUT`/`$GITHUB_ENV`, and must keep its own scope check.
