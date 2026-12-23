#!/usr/bin/env bash
set -euo pipefail
systemctl --user show --property=Version
pnpm exec turbo run build --filter @hobo/cli --output-logs=errors-only
pnpm --filter @hobo/cli exec vitest run --config vitest.native.config.ts
