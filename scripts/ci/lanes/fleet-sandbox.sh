#!/usr/bin/env bash
set -euo pipefail

if [ "$(id -u)" -eq 0 ] || ! sudo -n true; then
  echo "::error::fleet-sandbox needs a user other than root with passwordless sudo, because it tests the rootless and the rootful sandbox"
  exit 1
fi
for setting in apparmor_restrict_unprivileged_userns=0 unprivileged_userns_clone=1; do
  if [ -e "/proc/sys/kernel/${setting%=*}" ]; then sudo -n sysctl -w "kernel.${setting}"; fi
done

export HOBO_FLEET_NATS_SERVER_BIN=nats-server
"$HOBO_FLEET_NATS_SERVER_BIN" --version

pnpm exec turbo run build --filter=@hobo/fleet-agent --filter=@hobo/fleet-authority --filter=@hobo/ci-gh-actions \
  --output-logs=new-only --concurrency="${HOBO_TURBO_CONCURRENCY:-100%}"

log="${LANE_TMP:?LANE_TMP is required}/fleet-sandbox.log"
root_cache="$LANE_TMP/sandbox-rootful"
own_root_files() {
  sudo -n rm -rf "$root_cache"
  sudo -n chown -R --reference=package.json node_modules/.vite*
}
trap own_root_files EXIT

HOBO_FLEET_SANDBOX_CACHE="$LANE_TMP/sandbox-rootless" timeout 200 pnpm exec vitest run \
  packages/internal/fleet/agent/test/sandbox/isolation.integration.test.ts \
  packages/internal/fleet/authority/acceptance/enroll-and-run.integration.test.ts \
  packages/internal/providers/ci/gh-actions/test/fleet-fence.integration.test.ts 2>&1 | tee "$log"

sudo -n env "PATH=$PATH" "CI=${CI:-}" "HOBO_FLEET_SANDBOX_CACHE=$root_cache" timeout 200 node_modules/.bin/vitest run \
  packages/internal/fleet/agent/test/sandbox/isolation.integration.test.ts 2>&1 | tee -a "$log"

if grep -qE '[0-9]+ skipped' "$log"; then
  echo "::error::fleet-sandbox: a sandbox suite skipped tests"
  exit 1
fi
