#!/usr/bin/env bash
set -euo pipefail
if [ -z "${CI_BASE:-}" ]; then
  echo "no diff base; running the lane"
  exit 0
fi
result="$(git diff --name-only "$CI_BASE" HEAD \
  | node --experimental-strip-types --no-warnings scripts/ci/job-scope.mts --base="$CI_BASE" --product-only \
    scripts/ci/lanes/kv-live.sh \
    scripts/ci/lanes/kv-live.scope.sh \
    scripts/ci/lanes/kv-live.json \
    vitest.config.ts \
    packages/internal/data/kv/test/ephemeral-resp.test.ts \
    packages/internal/providers/data/upstash/test/ephemeral-state.test.ts \
    packages/internal/providers/runtime/dapr/test/actor-journal-live.test.ts \
    packages/internal/providers/runtime/dapr/test/actor-journal-faults-live.test.ts \
    packages/internal/providers/runtime/dapr/test/fixtures/dapr-actor-process.ts)"
printf '%s\n' "$result"
if grep -qx 'run=true' <<<"$result"; then exit 0; fi
echo "the diff does not reach the live Valkey and Dapr suites"
exit 78
