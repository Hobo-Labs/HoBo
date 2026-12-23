#!/usr/bin/env bash
set -euo pipefail

bash "$(dirname "${BASH_SOURCE[0]}")/cd-mutation.scope.sh"

shard="${LANE_SHARD:?LANE_SHARD is required}"
if [ "$shard" = 3 ]; then
	pnpm exec turbo run build --filter=@hobo/core \
		--concurrency="${HOBO_TURBO_BUILD_CONCURRENCY:-100%}" --output-logs=new-only
	timeout 15m pnpm run test:mutation
	exit
fi
if [ "$shard" = 4 ]; then
	filters=(--filter=@hobo/economics-dispatcher --filter=@hobo/economics-broker
		--filter=@hobo/control-plane --filter=@hobo/deployment-client)
	pnpm exec turbo run build "${filters[@]}" \
		--concurrency="${HOBO_TURBO_BUILD_CONCURRENCY:-100%}" --output-logs=new-only
	timeout 15m pnpm --workspace-concurrency=1 "${filters[@]}" \
		run test:oracles --sample 5 --seed 4728
	exit
fi

pnpm exec turbo run build --filter=@hobo/cd-core --filter=@hobo/cd-resolver-components \
	--filter=@hobo/example-cd-conformance-kit \
	--concurrency="${HOBO_TURBO_BUILD_CONCURRENCY:-100%}" --output-logs=new-only

typecheck=0
if [ "${EVENT_NAME:-}" = "workflow_dispatch" ]; then typecheck=1; fi
HOBO_MUTATION_SHARD="$((shard + 1))" HOBO_MUTATION_TYPECHECK="$typecheck" \
	timeout 15m pnpm run test:mutation:cd
