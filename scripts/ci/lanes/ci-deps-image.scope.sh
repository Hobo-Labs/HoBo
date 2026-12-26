#!/usr/bin/env bash
set -euo pipefail
if [ "${EVENT_NAME:-}" = "workflow_dispatch" ]; then
  exit 0
fi
case "${EVENT_NAME:-}" in
  pull_request | merge_group*) ;;
  *)
    echo "the CI deps image publisher builds this image on main"
    exit 78
    ;;
esac
base="${CI_BASE:-}"
if [ -z "$base" ]; then exit 0; fi
changed="$(git diff --name-only "$base" HEAD -- \
  .npmrc \
  .pnpmfile.cjs \
  patches \
  pnpm-workspace.yaml \
  packages/internal/providers/ci/gh-actions/deploy/ci-runner/deps \
  scripts/ci/deps-key.mts \
  scripts/ci/deps-layer-buckets.mts \
  scripts/ci/deps-layer.mts \
  scripts/ci/lanes/ci-deps-image.sh \
  scripts/lib/deps-key.mts \
  scripts/lib/ts-source-resolve.mts \
  packages/internal/providers/ci/gh-actions/src/isolated-worker/worker-storage-fs.ts \
  packages/internal/providers/ci/gh-actions/src/isolated-worker/work-dir-inode-breakdown.ts \
  packages/internal/providers/ci/gh-actions/src/isolated-worker/work-dir-local-inodes.ts \
  scripts/test/ci-deps-image-mount.test.ts)"
if [ -z "$changed" ]; then
  echo "no deps image input changed"
  exit 78
fi
