#!/usr/bin/env bash
set -euo pipefail

image=$(node -p 'require("./packages/internal/data/core/deploy/live-engine-images.json").postgres16')
valkey_image=valkey/valkey:8.1@sha256:77155c89fcd7fd7a2c129f308630ca0807dc152b913897c7b03e5cfc29197dc0
log="${LANE_TMP:?LANE_TMP is required}/cli-postgres.log"

timeout 400 pnpm exec turbo run build --filter=@hobo/cli^... --filter=@hobo/control-plane-integration^... \
  --output-logs=new-only --concurrency="${HOBO_TURBO_CONCURRENCY:-100%}"

containers=()
trap 'docker rm --force --volumes "${containers[@]}" >/dev/null' EXIT
postgres=$(timeout 180 docker run --detach --publish 127.0.0.1::5432 \
  --env POSTGRES_HOST_AUTH_METHOD=trust "$image" postgres -c fsync=off)
containers+=("$postgres")
valkey=$(timeout 180 docker run --detach --publish 127.0.0.1::6379 "$valkey_image" \
  valkey-server --save "" --appendonly no)
containers+=("$valkey")
address=$(docker port "$postgres" 5432/tcp)
timeout 60 docker exec "$postgres" sh -c \
  'until pg_isready --host=127.0.0.1 --username=postgres; do sleep 0.5; done'
export HOBO_TEST_POSTGRES_URL="postgres://postgres@$address/postgres"
address=$(docker port "$valkey" 6379/tcp)
timeout 60 docker exec "$valkey" sh -c 'until valkey-cli ping; do sleep 0.5; done'
export HOBO_TEST_VALKEY_URL="redis://$address"

timeout 180 pnpm --filter @hobo/cli exec vitest run \
  test/cd-store-fleet.test.ts test/hosting-postgres-budget-authority.test.ts \
  test/hosted-billing.test.ts test/hosting-host.test.ts 2>&1 | tee "$log"
timeout 180 pnpm --filter @hobo/control-plane-integration exec vitest run \
  test/tenant-lifecycle-live.test.ts test/tenant-quota-live.test.ts 2>&1 | tee -a "$log"
timeout 180 pnpm --filter @hobo/relay exec vitest run test/tenant-plan.test.ts 2>&1 | tee -a "$log"

if grep -qE '[0-9]+ skipped' "$log"; then
  echo "::error::cli-postgres: a live suite skipped tests"
  exit 1
fi
