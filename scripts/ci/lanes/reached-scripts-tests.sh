#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/bases.sh"

reached="$LANE_TMP/reached"
base="$(lane_pr_base)"
git diff --name-only --no-renames "$base" HEAD |
	node --experimental-strip-types --no-warnings scripts/ci/scripts-test-selection.mts --reached > "$reached"

mapfile -t tests < "$reached"
if (( ${#tests[@]} > 0 )); then
	for test in "${tests[@]}"; do
		if [[ "$test" == *impeccable* ]] || grep -Fq 'playwright-browser' "$test"; then
			PLAYWRIGHT_CHROMIUM_PATH="$(bash scripts/ci/chromium.sh)"
			export PLAYWRIGHT_CHROMIUM_PATH
			break
		fi
	done
fi

node --import ./scripts/lib/ts-loader.mts scripts/ci/scripts-test-imports.mts --files-from="$reached" > "$LANE_TMP/imported-builds"
mapfile -t filters < "$LANE_TMP/imported-builds"
if (( ${#filters[@]} > 0 )); then
	pnpm exec turbo run build "${filters[@]}" \
		--output-logs=new-only --concurrency="${HOBO_TURBO_BUILD_CONCURRENCY:-100%}"
fi
export NODE_COMPILE_CACHE="${NODE_COMPILE_CACHE:-${RUNNER_TEMP:-$LANE_TMP}/hobo-script-bytecode}"
pnpm run test:scripts --include-manual --files-from="$reached"
