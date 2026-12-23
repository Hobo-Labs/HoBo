#!/usr/bin/env bash
set -euo pipefail

shard="${LANE_SHARD:?LANE_SHARD is required}"
shards="${LANE_SHARDS:?LANE_SHARDS is required}"

manifests="$(git grep -lF '"test:deep":' -- 'packages/**/package.json' 'tools/**/package.json' 'apps/**/package.json')"
filters=()
index=0
while read -r manifest; do
	if ((index % shards == shard)); then filters+=("--filter=./$(dirname "$manifest")"); fi
	index=$((index + 1))
done <<<"$manifests"
if ((${#filters[@]} == 0)); then
	echo "Shard $shard has no package with a deep tier" >&2
	exit 1
fi

pnpm exec turbo run build test:deep "${filters[@]}" --continue \
	--concurrency="${HOBO_TURBO_BUILD_CONCURRENCY:-100%}" --output-logs=new-only
