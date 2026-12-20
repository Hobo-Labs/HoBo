#!/usr/bin/env bash
set -euo pipefail
export HOBO_DOCKER_LANE=1
test -S /var/run/docker.sock
docker info >/dev/null
mise exec -- pnpm exec turbo run test --filter=@hobo/ci-gh-actions --output-logs=new-only --concurrency=100% -- \
  test/pinned-postgres-testcontainers.test.ts
