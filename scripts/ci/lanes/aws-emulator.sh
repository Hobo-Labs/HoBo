#!/usr/bin/env bash
set -euo pipefail
pnpm exec turbo run build \
  --filter=@hobo/yard-aws \
  --filter=@hobo/economics-pricing \
  --filter=@hobo/economics-broker \
  --filter=@hobo/economics-dispatcher \
  --filter=@hobo/bindles \
  --concurrency="${HOBO_TURBO_CONCURRENCY:-1}"
pnpm --filter @hobo/yard-aws run test:aws-emulator
