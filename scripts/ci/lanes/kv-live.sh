#!/usr/bin/env bash
set -euo pipefail

image=valkey/valkey:8.1@sha256:77155c89fcd7fd7a2c129f308630ca0807dc152b913897c7b03e5cfc29197dc0
server="${LANE_TMP:?LANE_TMP is required}/valkey-server"
log="$LANE_TMP/kv-live.log"

container="$(timeout 180 docker create "$image")"
trap 'docker rm --force --volumes "$container" >/dev/null' EXIT
docker cp "$container:/usr/local/bin/valkey-server" "$server"
"$server" --version
export HOBO_VALKEY_SERVER_BIN="$server"

timeout 300 pnpm exec turbo run build \
  --filter=@hobo/data-kv... \
  --filter=@hobo/data-upstash... \
  --output-logs=new-only --concurrency="${HOBO_TURBO_CONCURRENCY:-100%}"

{
  timeout 120 pnpm --filter @hobo/data-kv exec vitest run \
    --config ../../../../vitest.config.ts test/ephemeral-resp.test.ts
  timeout 120 pnpm --filter @hobo/data-upstash exec vitest run \
    test/ephemeral-state.test.ts
} 2>&1 | tee "$log"

if grep -qE '[0-9]+ skipped' "$log"; then
  echo "::error::kv-live: a live suite skipped tests"
  exit 1
fi
