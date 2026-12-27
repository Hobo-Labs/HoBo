#!/usr/bin/env bash
set -euo pipefail

relay_version=1.4.1
case "$(uname -m)" in
  x86_64)
    target=x86_64-unknown-linux-musl
    digest=75254641e3fad7fcbac6dee4d485556fbe06ef708340a9d8810469270ba626b8
    ;;
  aarch64)
    target=aarch64-unknown-linux-musl
    digest=3fc0c2d67c1cd66250bf82f3e2f17a985b7081a3d272186bad9d63e3f2347b38
    ;;
  *)
    echo "::error::no pinned iroh relay for $(uname -m)"
    exit 1
    ;;
esac
export HOBO_FLEET_NATS_SERVER_BIN=nats-server
"$HOBO_FLEET_NATS_SERVER_BIN" --version

pnpm exec turbo run build --filter=@hobo/fleet-nats --filter=@hobo/fleet-authority --filter=@hobo/fleet-p2p \
  --output-logs=new-only --concurrency="${HOBO_TURBO_CONCURRENCY:-100%}"

archive="${LANE_TMP:?LANE_TMP is required}/iroh-relay.tar.gz"
for attempt in 1 2 3 4 5; do
  pnpm --dir packages/internal/fleet/p2p exec node --input-type=module --eval '
    import { writeFileSync } from "node:fs";
    import { fetchPinned } from "@hobo/core/fetch-pinned";
    const [url, digest, file] = process.argv.slice(1);
    writeFileSync(file, await fetchPinned(url, digest));
  ' "https://github.com/n0-computer/iroh/releases/download/v${relay_version}/iroh-relay-v${relay_version}-${target}.tar.gz" \
    "$digest" "$archive" && break
  [ "$attempt" -lt 5 ] || exit 1
  sleep 3
done
tar -xzf "$archive" -C "$LANE_TMP" ./iroh-relay
export HOBO_FLEET_IROH_RELAY_BIN="$LANE_TMP/iroh-relay"

suites=()
timeout 400 pnpm --filter @hobo/fleet-nats run test:integration &
suites+=("$!")
timeout 400 pnpm --filter @hobo/fleet-authority exec vitest run --config ../../../../vitest.config.ts \
  test/ops/restore.integration.test.ts test/ops/rotation.integration.test.ts &
suites+=("$!")
timeout 400 pnpm --filter @hobo/fleet-p2p run test:integration &
suites+=("$!")
failed=0
for suite in "${suites[@]}"; do
  wait "$suite" || failed=1
done
exit "$failed"
