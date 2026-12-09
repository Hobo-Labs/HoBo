#!/usr/bin/env bash
set -euo pipefail
SHARD="${LANE_SHARD:?LANE_SHARD is required}"
SHARD_TOTAL="${LANE_SHARDS:?LANE_SHARDS is required}"
if [ "$SHARD_TOTAL" -ne 3 ]; then
  echo "pricing-gate runs as three shards: the composed Rivet live suite, the rest of @hobo/iac-alchemy-rivet, and the rest of the cone" >&2
  exit 1
fi
rivet_suite() {
  HOBO_TEST_TIMEOUT=120000 pnpm exec turbo run test \
    --filter=@hobo/iac-alchemy-rivet \
    --continue \
    --concurrency=1 \
    -- "$@"
}
case "$SHARD" in
  0)
    rivet_suite test/rivet-composed-live.test.ts
    exit 0
    ;;
  1)
    workers="${HOBO_TEST_MAX_WORKERS:-$(nproc)}"
    if [[ ! "$workers" =~ ^[1-9][0-9]*$ ]] || [ "$workers" -lt 2 ]; then
      rivet_suite --exclude=test/rivet-composed-live.test.ts
      exit 0
    fi
    graph="$(pnpm exec turbo run test --filter=@hobo/iac-alchemy-rivet --dry=json)"
    builds="$(jq -er '[.tasks[] | select(.task == "build") | .taskId] | select(length > 0) | .[]' <<< "$graph")"
    mapfile -t build_tasks <<< "$builds"
    pnpm exec turbo run "${build_tasks[@]}" --concurrency="${HOBO_TURBO_BUILD_CONCURRENCY:-100%}"
    TURBO_HASH=prepared pnpm --filter @hobo/iac-alchemy-rivet run pretest
    count=3
    if [ "$workers" -lt "$count" ]; then count="$workers"; fi
    pids=()
    for ((shard=1; shard<=count; shard++)); do
      (
        scratch="$(mktemp -d "${TMPDIR:-/tmp}/rivet-ci.XXXXXX")"
        trap 'rm -rf -- "$scratch"' EXIT
        export TMPDIR="$scratch" XDG_STATE_HOME="$scratch/state" XDG_CACHE_HOME="$scratch/cache"
        HOBO_TEST_TIMEOUT=120000 pnpm --filter @hobo/iac-alchemy-rivet exec vitest run \
          --config=../../../../scripts/ci/rivet-vitest-shard.config.ts \
          --exclude=test/rivet-composed-live.test.ts --shard="$shard/$count"
      ) > "$LANE_TMP/rivet-shard-$shard.log" 2>&1 &
      pids+=("$!")
    done
    status=0
    for i in "${!pids[@]}"; do
      wait "${pids[i]}" || status=1
      cat "$LANE_TMP/rivet-shard-$((i + 1)).log"
    done
    exit "$status"
    ;;
esac
node --experimental-strip-types --test test/iac-alchemy-core-boundary.test.ts
node --experimental-strip-types --test scripts/test/pricing-workflow-model-trigger.test.ts
HOBO_TEST_TIMEOUT=120000 pnpm exec turbo run build test \
  --filter=@hobo/economics-pricing \
  --filter=@hobo/economics-broker \
  --filter=@hobo/control-plane \
  --filter=@hobo/core \
  --filter=@hobo/runtime-core \
  --filter=@hobo/runtime-rivet \
  --filter=@hobo/testing-conformance \
  --filter=@hobo/runtime-wit \
  --filter=@hobo/iac-alchemy \
  --filter=@hobo/economics-dispatcher \
  --filter=@hobo/data-events \
  --filter=@hobo/manifest-provider \
  --continue \
  --concurrency=1
pnpm exec turbo run build --filter=@hobo/iac-alchemy-rivet --filter=@hobo/bindles --filter=@hobo/runtime-local --concurrency=1
pnpm exec vitest run test/iac-alchemy-integration.test.ts test/iac-alchemy-cloudflare-catalog.test.ts
pnpm --filter @hobo/runtime-wit run wit:check
pnpm --filter @hobo/economics-pricing run test:contract:consumer
pnpm --filter @hobo/economics-dispatcher run test:contract:consumer
