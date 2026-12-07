#!/usr/bin/env bash
set -euo pipefail
node --experimental-strip-types --test test/iac-alchemy-core-boundary.test.ts
node --experimental-strip-types --test scripts/test/pricing-workflow-model-trigger.test.ts
HOBO_TEST_TIMEOUT=120000 pnpm exec turbo run build test \
  --filter=@hobo/economics-pricing \
  --filter=@hobo/economics-broker \
  --filter=@hobo/control-plane \
  --filter=@hobo/core \
  --filter=@hobo/runtime-core \
  --filter=@hobo/runtime-rivet \
  --filter=@hobo/testing-conformance \
  --filter=@hobo/runtime-wit \
  --filter=@hobo/iac-alchemy \
  --filter=@hobo/iac-alchemy-rivet \
  --filter=@hobo/economics-dispatcher \
  --filter=@hobo/data-events \
  --filter=@hobo/manifest-provider \
  --continue \
  --concurrency=1
pnpm exec turbo run build --filter=@hobo/bindles --filter=@hobo/runtime-local --concurrency=1
pnpm exec vitest run test/iac-alchemy-integration.test.ts test/iac-alchemy-cloudflare-catalog.test.ts
pnpm --filter @hobo/runtime-wit run wit:check
pnpm --filter @hobo/economics-pricing run test:contract:consumer
pnpm --filter @hobo/economics-dispatcher run test:contract:consumer
