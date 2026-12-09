#!/usr/bin/env bash
set -euo pipefail
if [ "${ROUTE_ATTESTED:-}" = "true" ] && [[ "${ROUTE_ATTESTED_JOBS:-}" == *'"release-contract"'* ]]; then
  echo "the route job verified a signed local run of release-contract for this tree"
  exit 78
fi
export HOBO_RELEASE_TURBO_BASE=origin/main
SHARD="${LANE_SHARD:-0}"
SHARD_TOTAL="${LANE_SHARDS:-1}"

if [ "$SHARD" = 0 ]; then
  pnpm run lint:shell:changed -- --base=HEAD^1

  staging="$LANE_TMP/hobo-release-staging"
  mkdir -p "$staging"
  node --no-warnings scripts/release/npm-publish-scope.mts packages/core/kernel/package.json "$staging/package.json"
  grep -q '@hobo-labs/core' "$staging/package.json"
fi

if [ "${EVENT_NAME:-}" = "workflow_dispatch" ] \
  || ! git diff --quiet HEAD^1 HEAD -- .github/workflows/release-hobo.yml scripts/ci/lanes/release-contract.sh; then
  selection=--all
else
  selection=--explain
fi
IMAGE_IDS="$(HOBO_CHECK_BASE=HEAD^1 node --no-warnings scripts/release/release-oci-affected.mts \
  "$selection" "--shard=$SHARD/$SHARD_TOTAL")"
echo "shard ${SHARD}/${SHARD_TOTAL}: ${IMAGE_IDS:-none}"
if [ -z "$IMAGE_IDS" ]; then
  exit 0
fi

sdk_attempted=0
cli_attempted=0
declare -a live_candidates=()
cleanup_images() {
  for id in "${live_candidates[@]}"; do
    node --no-warnings scripts/release/build-release-oci-image.mts "$id" --cleanup-only || true
  done
  if [ "$cli_attempted" = 1 ]; then
    node --no-warnings scripts/release/build-release-oci-image.mts hobo-cli --cleanup-only || true
  fi
  if [ "$sdk_attempted" = 1 ]; then
    node --no-warnings scripts/release/build-release-oci-image.mts hobo-sdk --cleanup-only || true
  fi
}
trap cleanup_images EXIT

pr_number="$(node -e 'const fs = require("node:fs"); const p = process.env.GITHUB_EVENT_PATH; const n = p && fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")).pull_request?.number : undefined; process.stdout.write(String(n ?? "manual"))')"
export IMAGE_IDS
export RUNNER_ENVIRONMENT="${RUNNER_ENVIRONMENT:-}"
export HOBO_RELEASE_OCI_AFFECTED_IMAGE_IDS="$IMAGE_IDS"
export HOBO_RELEASE_TURBO_BASE=HEAD^1
export HOBO_RELEASE_VERSION="pr-${pr_number}"
export HOBO_RELEASE_REVISION="${GITHUB_SHA:-$(git rev-parse HEAD)}"
export HOBO_TURBO_CONCURRENCY=1

build() { node --no-warnings scripts/release/build-release-oci-image.mts "$@"; }
build --prepare-host
sdk_built=0
build_one() {
  local id="$1"
  echo "::group::${id}"
  local ok=1
  if [ "$sdk_built" = 0 ] && { [ "$id" = "hobo-cli" ] || [ "$id" = "hobo-mcp" ]; }; then
    sdk_attempted=1
    if HOBO_RELEASE_OCI_AFFECTED_IMAGE_IDS="${HOBO_RELEASE_OCI_AFFECTED_IMAGE_IDS} hobo-sdk" \
      build hobo-sdk --keep-candidate --host-prepared; then
      sdk_built=1
    else
      ok=0
    fi
  fi
  if [ "$ok" = 1 ] && [ "$id" = "hobo-mcp" ] && ! docker image inspect "hobo-cli:candidate${HOBO_RELEASE_CANDIDATE_SUFFIX:-}" >/dev/null 2>&1; then
    cli_attempted=1
    HOBO_RELEASE_OCI_AFFECTED_IMAGE_IDS="${HOBO_RELEASE_OCI_AFFECTED_IMAGE_IDS} hobo-cli" \
      build hobo-cli --keep-candidate --host-prepared || ok=0
  fi
  if [ "$ok" = 1 ]; then
    case "$id" in
      hobo-sdk) sdk_attempted=1 ;;
      hobo-cli) cli_attempted=1 ;;
      *) live_candidates+=("$id") ;;
    esac
    if build "$id" --keep-candidate --host-prepared; then
      if [ "$id" = hobo-sdk ]; then sdk_built=1; fi
    else
      ok=0
    fi
  fi
  if [ "$ok" = 1 ]; then
    HOBO_RELEASE_OCI_CONTRACT=live HOBO_RELEASE_OCI_IMAGE_ID="$id" \
      pnpm exec vitest run scripts/test/release-oci-image-contract.test.ts || ok=0
  fi
  if [ "$id" != hobo-sdk ] && { [ "$id" != hobo-cli ] || [[ " $IMAGE_IDS " != *" hobo-mcp "* ]]; }; then
    build "$id" --cleanup-only
  fi
  echo "::endgroup::"
  if [ "$ok" = 0 ]; then
    echo "::error::release image ${id} failed"
    return 1
  fi
}
failed=()
for id in $IMAGE_IDS; do
  if [ "$id" = "hobo-mcp" ] || [ "$id" = "hobo-cli" ]; then continue; fi
  if ! build_one "$id"; then failed+=("$id"); fi
done
if [[ " $IMAGE_IDS " == *" hobo-cli "* ]]; then
  if ! build_one hobo-cli; then failed+=("hobo-cli"); fi
fi
if [[ " $IMAGE_IDS " == *" hobo-mcp "* ]]; then
  if ! build_one hobo-mcp; then failed+=("hobo-mcp"); fi
fi
if [ "${#failed[@]}" -gt 0 ]; then
  echo "failed images: ${failed[*]}"
  exit 1
fi
