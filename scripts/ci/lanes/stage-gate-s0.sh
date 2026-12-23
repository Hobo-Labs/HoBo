#!/usr/bin/env bash
set -euo pipefail
export SOURCE_DATE_EPOCH=1704067200
status=0
pnpm exec turbo run build --filter "./packages/**" --filter @hobo/stage-gate \
	--continue=dependencies-successful --output-logs=errors-only || status=$?
node tools/stage-gate/dist/cli.js run s0 --out .tmp/stage-gate-s0.record.json || status=$?
exit "$status"
