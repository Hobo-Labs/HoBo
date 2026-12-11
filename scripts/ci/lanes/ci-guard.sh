#!/usr/bin/env bash
set -euo pipefail
node --import tsx tools/ci-guard/bin/assert-ci-contract.ts
pnpm --filter @hobo/ci-guard run test
node --experimental-strip-types --no-warnings scripts/ci/actionlint.mts
