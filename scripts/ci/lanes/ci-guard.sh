#!/usr/bin/env bash
set -euo pipefail
bash scripts/ci/lanes/ci-guard.scope.sh || exit $?
node --import ./scripts/lib/ts-loader.mts tools/ci-guard/bin/assert-ci-contract.ts
node --experimental-strip-types --no-warnings scripts/ci/actionlint.mts
