#!/usr/bin/env bash
set -euo pipefail

image=valkey/valkey:8.1@sha256:77155c89fcd7fd7a2c129f308630ca0807dc152b913897c7b03e5cfc29197dc0
daprd_image=daprio/daprd:1.19.3@sha256:fdc1337c9e237cb5ff5a4fe394221b79d7456cee96de6440b35d7845f636a997
server="${LANE_TMP:?LANE_TMP is required}/valkey-server"
daprd="$LANE_TMP/daprd"
log="$LANE_TMP/kv-live.log"

containers=()
trap 'docker rm --force --volumes "${containers[@]}" >/dev/null' EXIT
container="$(timeout 180 docker create "$image")"
containers+=("$container")
docker cp "$container:/usr/local/bin/valkey-server" "$server"
"$server" --version
container="$(timeout 180 docker create "$daprd_image" /daprd)"
containers+=("$container")
docker cp "$container:/daprd" "$daprd"
"$daprd" --version
export HOBO_VALKEY_SERVER_BIN="$server"
export HOBO_DAPRD_BIN="$daprd"

timeout 300 pnpm exec turbo run build \
  --filter=@hobo/data-kv... \
  --filter=@hobo/data-upstash... \
  --filter=@hobo/runtime-dapr... \
  --filter=@hobo/testing-conformance... \
  --output-logs=new-only --concurrency="${HOBO_TURBO_CONCURRENCY:-100%}"

{
  timeout 120 pnpm --filter @hobo/data-kv exec vitest run \
    --config ../../../../vitest.config.ts test/ephemeral-resp.test.ts
  timeout 120 pnpm --filter @hobo/data-upstash exec vitest run \
    test/ephemeral-state.test.ts
  timeout 180 pnpm --filter @hobo/runtime-dapr exec vitest run \
    --config ../../../../../vitest.config.ts \
    test/actor-journal-live.test.ts test/actor-journal-faults-live.test.ts
} 2>&1 | tee "$log"

if grep -qE '[0-9]+ skipped' "$log"; then
  echo "::error::kv-live: a live suite skipped tests"
  exit 1
fi
