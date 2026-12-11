#!/usr/bin/env bash
set -euo pipefail

SELECTED_LIST="${SCRIPTS_TESTS_PLAN:-}"
if [ ! -s "$SELECTED_LIST" ]; then
	SELECTED_LIST="${LANE_TMP:?LANE_TMP is required}/scripts-tests-selected"
	SCRIPTS_TESTS_LIST="$SELECTED_LIST" bash "$(dirname "${BASH_SOURCE[0]}")/scripts-tests.scope.sh"
fi
SELECTED=()
if [ -s "$SELECTED_LIST" ]; then SELECTED=(--files-from="$SELECTED_LIST"); fi

SHARD=()
if [ "${SCRIPTS_SHARD_BATCH:-}" != "true" ]; then
	SHARD=(--shard="${LANE_SHARD:?LANE_SHARD is required}/${LANE_SHARDS:?LANE_SHARDS is required}")
fi

BASE="$(git rev-parse --verify HEAD^1 2>/dev/null || true)"
if [ -z "$BASE" ]; then
	echo "Scripts-test build base is empty" >&2
	exit 1
fi
node --import ./scripts/lib/ts-loader.mts scripts/ci/scripts-test-imports.mts --promotion "${SHARD[@]}" "${SELECTED[@]}" \
	> "$LANE_TMP/scripts-tests-import-filters"
mapfile -t IMPORTED < "$LANE_TMP/scripts-tests-import-filters"
git diff --name-only "$BASE" HEAD \
	| node --experimental-strip-types --no-warnings scripts/ci/affected-lanes.mts --base="$BASE" \
		> "$LANE_TMP/scripts-tests-affected-lanes"
mapfile -t AFFECTED < "$LANE_TMP/scripts-tests-affected-lanes"
if (( ${#IMPORTED[@]} == 0 && ${#AFFECTED[@]} == 0 )); then
	echo "No workspace packages are required for this scripts shard"
else
	timeout 25m pnpm exec turbo run build \
		"${IMPORTED[@]}" \
		"${AFFECTED[@]}" \
		--output-logs=new-only --concurrency="${HOBO_TURBO_BUILD_CONCURRENCY:-100%}"
fi

if [ -z "${NODE_V8_COVERAGE:-}" ]; then
	export NODE_COMPILE_CACHE="${NODE_COMPILE_CACHE:-${RUNNER_TEMP:-$LANE_TMP}/hobo-script-bytecode}"
fi
timeout 12m env -u GITHUB_HEAD_REF -u GITHUB_BASE_REF pnpm run test:scripts --promotion "${SHARD[@]}" "${SELECTED[@]}"
