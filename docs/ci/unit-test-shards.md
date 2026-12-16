---
type: Maintenance guide
title: "Root unit test shards"
description: "Maintaining the Turbo inputs for root unit test shards."
tags: [ci, tests]
---

# Root unit test shards

Each root unit test must be an input of its assigned Turbo shard. The first
shard includes `test/fleet-enrollment-scorecard.eval.test.ts`, so editing that
test invalidates the cached result. Run `scripts/test/unit-test-coverage.test.ts`
to check the assignments against Turbo's dry-run graph.

When a package test script already supplies `--passWithNoTests`, the shard
planner does not append that option again. MCP launcher fixtures invoke Bash
with `--norc` so host startup files cannot replace their synthetic PATH. SDK
artifact assertions include the platform SDK's browser condition alongside its
default export.

The fleet enrollment workflow runs both jobs for ready pull requests. Draft
pull requests wait until they are marked ready for review. New runs wait for
earlier runs on the same ref instead of canceling them.
The fleet store job has a 40-minute limit to leave more time for database tests
after a slow dependency install.

The AWS budget emulator tests exercise priced and unpriced admission when a
provider operation has an uncertain outcome.

The release integration gate is skipped when a draft's shards are intentionally
skipped. Ready pull requests and merge groups still require successful shards.
