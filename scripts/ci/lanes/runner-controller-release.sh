#!/usr/bin/env bash
set -euo pipefail
if [ "${HOBO_CI_BATCH_BUILD:-}" = "1" ]; then
	node --no-warnings scripts/dev/build-workspace.mts --filter @hobo/ci-gh-actions --verify-generated
else
	build_workers="$(node --no-warnings scripts/ci/dependent-tests.mts --build-concurrency)"
	pnpm exec turbo run build --filter=@hobo/ci-gh-actions --output-logs=new-only --concurrency="$build_workers"
fi
rm -f "$LANE_TMP/staged"
node --no-warnings scripts/release/runner-controller-build.mts stage --staged "$LANE_TMP/runner-controller" --github-output "$LANE_TMP/staged"
node --no-warnings scripts/release/runner-controller-build.mts check --staged "$LANE_TMP/runner-controller" --digest "$(sed -n 's/^digest=//p' "$LANE_TMP/staged")"
