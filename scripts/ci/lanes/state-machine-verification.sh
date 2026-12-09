#!/usr/bin/env bash
set -euo pipefail

SHARD="${LANE_SHARD:?LANE_SHARD is required}"
SHARD_TOTAL="${LANE_SHARDS:?LANE_SHARDS is required}"

skills_file="${STATE_MACHINE_PLAN:-}"
if [ -z "$skills_file" ]; then
	skills_file="$(mktemp)"
	trap 'rm -f "$skills_file"' EXIT
	STATE_MACHINE_SKILLS_OUT="$skills_file" bash "$(dirname "${BASH_SOURCE[0]}")/state-machine-verification.scope.sh"
fi
selected=()
read -r -a selected < "$skills_file"
if [[ "${selected[0]:-all}" == all ]]; then selected=(); fi

python_bin="$(mise which python)"
python_dir="$(dirname "$python_bin")"
PYTHON_BIN="$python_bin"
PATH="$python_dir:$PATH"
export PYTHON_BIN PATH
python3 --version

packages=(
	@hobo/cli @hobo/economics-dispatcher @hobo/ci-core @hobo/cd-core
	@hobo/identity-core @hobo/data-eventstore-sqlite @hobo/runtime-core
)
filters=()
for package in "${packages[@]}"; do filters+=("--filter=$package"); done
pnpm exec turbo run build "${filters[@]}" \
	--concurrency="${HOBO_TURBO_BUILD_CONCURRENCY:-100%}" --output-logs=new-only
export HOBO_FORMAL_BUILT_PACKAGES="${packages[*]}"

tool_paths="$(timeout 10m node --no-warnings scripts/ci/prefetch-formal-verification-tools.mts)"
mapfile -t tools <<< "$tool_paths"
export TLA2TOOLS="${tools[0]:?Missing TLC path from prefetch}"
if [ -n "${tools[1]:-}" ]; then
	export BUDGET_Z3_PYTHONPATH="${tools[1]}"
fi

export FORMAL_MODEL_TIMEOUT_SEC=600
export FORMAL_SKILL_TIMEOUT_SEC=900
timeout 20m pnpm run verify:state-machines -- "--jobs=$(nproc)" "--shard=${SHARD}/${SHARD_TOTAL}" "${selected[@]}"
