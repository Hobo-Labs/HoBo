#!/usr/bin/env bash
set -euo pipefail

bash "$(dirname "${BASH_SOURCE[0]}")/cd-mutation.scope.sh"

pnpm exec turbo run build --filter=@hobo/cd-core --filter=@hobo/cd-resolver-components \
	--filter=@hobo/example-cd-conformance-kit \
	--concurrency="${HOBO_TURBO_BUILD_CONCURRENCY:-100%}" --output-logs=new-only

shard="${LANE_SHARD:?LANE_SHARD is required}"
typecheck=0
if [ "${EVENT_NAME:-}" = "schedule" ]; then typecheck=1; fi
status=0
HOBO_MUTATION_SHARD="$((shard + 1))" HOBO_MUTATION_TYPECHECK="$typecheck" \
	timeout 15m pnpm run test:mutation:cd || status=$?
if [ "$status" -ne 0 ]; then
	echo "::warning title=cd mutation shard $((shard + 1))::the cd mutation lane is advisory; Stryker exited ${status}"
fi
