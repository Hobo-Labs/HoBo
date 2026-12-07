#!/usr/bin/env bash
set -euo pipefail
pnpm exec turbo run build \
  --filter=@hobo/yard-aws \
  --filter=@hobo/yard-cloudflare \
  --filter=@hobo/economics-pricing \
  --filter=@hobo/economics-broker \
  --filter=@hobo/economics-dispatcher \
  --filter=@hobo/bindles \
  --concurrency=1
pnpm --filter @hobo/yard-aws run test:aws-emulator
pnpm exec tsc --noEmit -p packages/providers/cloud/cloudflare-yard/tsconfig.cloudflare-storage-tests.json
pnpm exec vitest run packages/providers/cloud/cloudflare-yard/test/cloudflare-external-runtime.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-external-mapper.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-external-budget.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-external-routing.test.ts
docker pull postgres@sha256:81e77a4833487b8132fe4b00bedd39dc3f74b8641e387f19312a48f7de218c2e
docker pull cloudflare/proxy-everything:3cb1195@sha256:0ef6716c52430096900b150d84a3302057d6cd2319dae7987128c85d0733e3c8
HOBO_CLOUDFLARE_CONTAINER_EMULATOR=1 pnpm exec vitest run packages/providers/cloud/cloudflare-yard/test/cloudflare-container-workerd.test.ts
pnpm exec vitest run packages/providers/cloud/cloudflare-yard/test/cloudflare-r2-wit.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-r2-workerd.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-native-r2.test.ts
pnpm exec vitest run packages/providers/cloud/cloudflare-yard/test/cloudflare-kv-wit.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-kv-workerd.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-kv-deadlines.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-native-kv.test.ts
pnpm exec vitest run packages/providers/cloud/cloudflare-yard/test/cloudflare-storage-component-workerd.test.ts
pnpm exec vitest run packages/providers/cloud/cloudflare-yard/test/cloudflare-d1-queue.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-d1-queue-plan.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-d1-queue-component.test.ts
pnpm exec vitest run packages/providers/cloud/cloudflare-yard/test/cloudflare-d1-topic-bus.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-d1-topic-bus-plan.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-d1-topic-component.test.ts
pnpm exec vitest run packages/providers/cloud/cloudflare-yard/test/cloudflare-d1-document.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-d1-document-plan.test.ts
pnpm exec vitest run packages/providers/cloud/cloudflare-yard/test/cloudflare-d1-composed-plan.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-r2-queue-composition.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-r2-queue-financial.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-http-workerd-compat.test.ts
pnpm exec vitest run packages/providers/cloud/cloudflare-yard/test/cloudflare-static-schedule.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-static-schedule-plan.test.ts
pnpm exec vitest run packages/providers/cloud/cloudflare-yard/test/cloudflare-support-report.test.ts
