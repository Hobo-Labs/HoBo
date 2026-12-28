#!/usr/bin/env bash
# Devcontainer bootstrap: mise project tools, deps, CI act shim, common agent helpers.
set -euo pipefail
cd "$(dirname "$0")/.."

export PATH="${HOME}/.local/bin:${PATH}"
bash scripts/dev/bootstrap.sh

tool_paths=$(mise bin-paths | paste -sd: -)
export PATH="$tool_paths:$PATH"

mkdir -p .tools/ci
pnpm install --prefer-offline --frozen-lockfile --config.confirmModulesPurge=false &
install_pid=$!
if ! command -v headroom >/dev/null; then
  uv tool install --python /usr/local/bin/python3 'headroom-ai[mcp]' ||
    echo "Deferring Headroom to the common agent installer" >&2
fi
wait "$install_pid"
(
  node_modules/.bin/turbo run build --filter=@hobo/ci-gh-actions --concurrency=100%
  NODE_USE_ENV_PROXY="${NODE_USE_ENV_PROXY:-1}" node packages/internal/providers/ci/gh-actions/scripts/act-install.ts --directory .tools/ci
) &
build_pid=$!
tools=(--common-only --no-gbrain)
if [[ -z "${SKILLOPT_SPEC:-}" ]] && skillopt-train --help >/dev/null 2>&1 && skillopt-sleep --help >/dev/null 2>&1; then
  tools+=(--no-skillopt)
fi
tools_status=0
PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 \
  bash scripts/agent/setup-tools.sh "${tools[@]}" || tools_status=$?
wait "$build_pid"
exit "$tools_status"
