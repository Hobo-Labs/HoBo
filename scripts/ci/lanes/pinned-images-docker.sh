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
