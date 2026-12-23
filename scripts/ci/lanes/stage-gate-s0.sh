#!/usr/bin/env bash
set -euo pipefail
export SOURCE_DATE_EPOCH=1704067200
pnpm exec turbo run build --filter "./packages/**" --filter @hobo/stage-gate --output-logs=errors-only
node tools/stage-gate/dist/cli.js run s0 --out .tmp/stage-gate-s0.record.json
