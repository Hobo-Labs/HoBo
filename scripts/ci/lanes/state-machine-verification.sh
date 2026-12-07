#!/usr/bin/env bash
set -euo pipefail

SHARD="${LANE_SHARD:?LANE_SHARD is required}"
SHARD_TOTAL="${LANE_SHARDS:?LANE_SHARDS is required}"

bash "$(dirname "${BASH_SOURCE[0]}")/state-machine-verification.scope.sh"

python_bin="$(mise which python)"
python_dir="$(dirname "$python_bin")"
PYTHON_BIN="$python_bin"
PATH="$python_dir:$PATH"
export PYTHON_BIN PATH
python3 --version

pnpm exec turbo run build --filter=@hobo/cli --filter=@hobo/economics-dispatcher \
	--filter=@hobo/ci-core --filter=@hobo/cd-core --filter=@hobo/identity-core \
	--filter=@hobo/data-eventstore-sqlite --filter=@hobo/runtime-core \
	--concurrency="${HOBO_TURBO_BUILD_CONCURRENCY:-100%}" --output-logs=new-only

timeout 10m node --import tsx scripts/ci/prefetch-formal-verification-tools.mts

export FORMAL_MODEL_TIMEOUT_SEC=600
export FORMAL_SKILL_TIMEOUT_SEC=900
timeout 20m pnpm run verify:state-machines -- "--jobs=$(nproc)" "--shard=${SHARD}/${SHARD_TOTAL}"
