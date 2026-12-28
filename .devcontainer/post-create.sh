#!/usr/bin/env bash
# Devcontainer bootstrap: mise project tools, deps, CI act shim, common agent helpers.
set -euo pipefail
cd "$(dirname "$0")/.."

export PATH="${HOME}/.local/bin:${PATH}"
bash scripts/dev/bootstrap.sh

eval "$(mise activate bash)" 2>/dev/null || true

mkdir -p .tools/ci
pnpm install --frozen-lockfile --config.confirmModulesPurge=false
pnpm exec turbo run build --filter=@hobo/ci-gh-actions --concurrency=100%
NODE_USE_ENV_PROXY="${NODE_USE_ENV_PROXY:-1}" node packages/internal/providers/ci/gh-actions/scripts/act-install.ts --directory .tools/ci
if ! uv --version >/dev/null 2>&1 && uv_version=$(mise latest --installed uv 2>/dev/null) && [[ -n "$uv_version" ]]; then
  export MISE_UV_VERSION="$uv_version"
fi
bash scripts/agent/setup-tools.sh --common-only --no-gbrain
