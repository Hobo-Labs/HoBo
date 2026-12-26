#!/usr/bin/env bash
set -euo pipefail
PLAYWRIGHT_CHROMIUM_PATH="$(bash scripts/ci/chromium.sh)"
export PLAYWRIGHT_CHROMIUM_PATH
if [ "${HOBO_CI_BATCH_BUILD:-}" = "1" ]; then
	node --no-warnings scripts/dev/build-workspace.mts --filter @hobo/site --verify-generated
else
	build_workers="$(node --no-warnings scripts/ci/dependent-tests.mts --build-concurrency)"
	pnpm exec turbo run build --filter=@hobo/site... --output-logs=new-only --concurrency="$build_workers"
fi
verify() {
	node --import ./scripts/lib/ts-loader.mts "apps/site/scripts/$1-verify-dist.mts" --dist apps/site/dist
}
verify examples &
examples=$!
status=0
verify landing || status=$?
wait "$examples" || status=$?
exit "$status"
