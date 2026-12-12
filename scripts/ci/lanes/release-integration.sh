#!/usr/bin/env bash
set -euo pipefail
export TURBO_RUN_SUMMARY=true
timeout 12m pnpm exec turbo run build --filter=@hobo/cli... \
  --output-logs=new-only --concurrency="${HOBO_TURBO_CONCURRENCY:-100%}"
timeout 6m pnpm --filter @hobo/cli exec vitest run --config vitest.release-integration.config.ts --project release-candidate
