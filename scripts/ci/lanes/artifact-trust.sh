#!/usr/bin/env bash
set -euo pipefail
bash scripts/ci/lanes/artifact-trust.scope.sh || exit $?
pnpm exec turbo run build --filter=@hobo/runtime-componentize --output-logs=errors-only
node --import ./scripts/lib/ts-loader.mts tools/stage-gate/scripts/check-sign-verify.mts
node --import ./scripts/lib/ts-loader.mts tools/stage-gate/scripts/check-tamper-refuse.mts
