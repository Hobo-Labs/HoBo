#!/usr/bin/env bash
set -euo pipefail
if [ "${ROUTE_ATTESTED:-}" = "true" ] && [[ "${ROUTE_ATTESTED_JOBS:-}" == *'"release-contract"'* ]]; then
  echo "the route job verified a signed local run of release-contract for this tree"
  exit 78
fi
export HOBO_RELEASE_TURBO_BASE=origin/main
export HOBO_CI_JOB_LOG_DIR="$LANE_ARTIFACTS"

pnpm run lint:shell:changed -- --base=HEAD^1
pnpm exec turbo run build \
  --filter=@hobo/redaction --filter=@hobo/cd-release --filter=@hobo/economics-broker \
  --output-logs=new-only --concurrency="${HOBO_TURBO_CONCURRENCY:-1}"
node --no-warnings scripts/ci/run-job-command-report.mts \
  --label release-contract-vitest -- \
  pnpm exec vitest run \
  scripts/test/release-contract-vitest-scope.test.ts \
  scripts/test/release-git-tag.test.ts \
  scripts/test/release-oci-affected.test.ts \
  scripts/test/release-oci-attest-contract.test.ts \
  scripts/test/release-oci-image-contract.test.ts \
  scripts/test/release-pages-stale.test.ts \
  scripts/test/release-relevant-push.test.ts \
  scripts/test/release-sparse-cone.test.ts \
  scripts/test/release-version.test.ts \
  scripts/test/stage-release-oci-app.test.ts \
  scripts/test/stage-sdk-artifacts.test.ts \
  scripts/test/bundle-cli-preflight.test.ts \
  scripts/test/run-cli-sdk-bundle.test.ts \
  scripts/test/build-release-site-prebuild.test.ts \
  scripts/test/build-release-browser-wit-on-runner.test.ts \
  scripts/test/nbgv-release-version.test.ts \
  scripts/test/release-freight.test.ts \
  scripts/test/release-freight-cli.test.ts \
  scripts/test/deploy-site.test.ts
node --no-warnings --experimental-strip-types --test scripts/test/bundle-cli-declarations.test.ts scripts/test/verify-cli-sdk-artifacts.test.ts

staging="$LANE_TMP/hobo-release-staging"
mkdir -p "$staging"
node --no-warnings scripts/release/npm-publish-scope.mts packages/core/kernel/package.json "$staging/package.json"
grep -q '@hobo-labs/core' "$staging/package.json"

if [ "${EVENT_NAME:-}" = "workflow_dispatch" ] \
  || ! git diff --quiet HEAD^1 HEAD -- .github/workflows/release-hobo.yml scripts/ci/lanes/release-contract.sh; then
  images="$(HOBO_CHECK_BASE=HEAD^1 node --no-warnings scripts/release/release-oci-affected.mts --all)"
else
  images="$(HOBO_CHECK_BASE=HEAD^1 node --no-warnings scripts/release/release-oci-affected.mts --explain)"
fi
echo "affected: ${images}"
IMAGE_IDS="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).join(" "))' "$images")"
if [ -z "$IMAGE_IDS" ]; then
  exit 0
fi

cleanup_images() {
  for id in $IMAGE_IDS hobo-cli; do
    node --no-warnings scripts/release/build-release-oci-image.mts "$id" --cleanup-only || true
  done
}
trap cleanup_images EXIT

node --no-warnings scripts/ci/ensure-ci-worker-image.mts

pr_number="$(node -e 'const fs = require("node:fs"); const p = process.env.GITHUB_EVENT_PATH; const n = p && fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")).pull_request?.number : undefined; process.stdout.write(String(n ?? "manual"))')"
export IMAGE_IDS
export RUNNER_ENVIRONMENT="${RUNNER_ENVIRONMENT:-}"
export HOBO_RELEASE_OCI_AFFECTED_IMAGE_IDS="$IMAGE_IDS"
export HOBO_RELEASE_TURBO_BASE=HEAD^1
export HOBO_RELEASE_VERSION="pr-${pr_number}"
export HOBO_RELEASE_REVISION="${GITHUB_SHA:-$(git rev-parse HEAD)}"
export HOBO_CI_WORKER_IMAGE=hobo-ci-worker:local
export HOBO_TURBO_CONCURRENCY=1

build() { node --no-warnings scripts/release/build-release-oci-image.mts "$@"; }
build_one() {
  local id="$1"
  echo "::group::${id}"
  local ok=1
  if [ "$id" = "hobo-cli" ] || [ "$id" = "hobo-mcp" ]; then
    HOBO_RELEASE_OCI_AFFECTED_IMAGE_IDS="${HOBO_RELEASE_OCI_AFFECTED_IMAGE_IDS} hobo-sdk" \
      build hobo-sdk --keep-candidate || ok=0
  fi
  if [ "$id" = "hobo-mcp" ] && ! docker image inspect hobo-cli:candidate >/dev/null 2>&1; then
    HOBO_RELEASE_OCI_AFFECTED_IMAGE_IDS="${HOBO_RELEASE_OCI_AFFECTED_IMAGE_IDS} hobo-cli" \
      build hobo-cli --keep-candidate || ok=0
  fi
  if [ "$ok" = 1 ]; then build "$id" --keep-candidate || ok=0; fi
  if [ "$ok" = 1 ]; then
    HOBO_RELEASE_OCI_CONTRACT=live HOBO_RELEASE_OCI_IMAGE_ID="$id" \
      pnpm exec vitest run scripts/test/release-oci-image-contract.test.ts || ok=0
  fi
  if [ "$id" != "hobo-cli" ] || [[ " $IMAGE_IDS " != *" hobo-mcp "* ]]; then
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
