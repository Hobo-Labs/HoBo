#!/usr/bin/env bash
set -euo pipefail
export HOBO_DOCKER_LANE=1
export HOBO_TEST_POSTGRES_OCI=1
test -S /var/run/docker.sock
docker info >/dev/null
mise exec -- pnpm exec turbo run test --filter=@hobo/ci-gh-actions --output-logs=new-only --concurrency=100% -- \
  test/pinned-postgres-testcontainers.test.ts test/runner-host-live.test.ts
mise exec -- pnpm exec turbo run test --filter=@hobo/packs-postgres-oci --output-logs=new-only --concurrency=100% -- \
  test/container-conformance.test.ts

litestream_image=litestream/litestream:0.5@sha256:6b1f965e3f8d6bc6b8b6664f956526b340e10b5f7ae04dc2b51c9cbce097d1a1
nats_image=nats:2.12-alpine@sha256:b270f5e2428354c0335612694d7dd2fb588148e567a5757fdff325ef9c9332e6
nats_cli_image=natsio/nats-box:0.19.2@sha256:8031d190c7ee24081f3f27cc939fb647a1eeb29ebb5c60fef9b5b6c7a846d6a2
scratch=$(mktemp -d)
containers=()
finish() {
  for container in "${containers[@]}"; do
    docker rm --force --volumes "$container" >/dev/null || true
  done
  rm -rf "$scratch"
}
trap finish EXIT

litestream=$(timeout 120 docker create "$litestream_image")
containers+=("$litestream")
docker cp "$litestream:/usr/local/bin/litestream" "$scratch/litestream"
nats=$(timeout 120 docker run --detach --publish 127.0.0.1::4222 "$nats_image" -js)
containers+=("$nats")
timeout 120 docker run --rm --network "container:$nats" "$nats_cli_image" \
  sh -c 'until nats object add hobo; do sleep 1; done'
export HOBO_LITESTREAM_BIN="$scratch/litestream"
nats_address=$(docker port "$nats" 4222/tcp)
export HOBO_NATS_REPLICA_URL="nats://$nats_address/hobo"
mise exec -- pnpm exec turbo run build --filter=@hobo/patterns --output-logs=new-only --concurrency=100%
mise exec -- pnpm --filter @hobo/patterns exec vitest run --config ../../../../vitest.config.ts \
  test/litestream-pattern.test.ts
