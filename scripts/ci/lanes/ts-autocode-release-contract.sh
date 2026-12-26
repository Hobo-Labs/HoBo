#!/usr/bin/env bash
set -euo pipefail
node --import ./scripts/lib/ts-loader.mts --test scripts/test/ts-autocode-consumer-surface.test.ts
node --no-warnings scripts/dev/build-workspace.mts --filter ts-autocode-grounding
node --no-warnings scripts/release/check-packed-package.mts external/ts-autocode/packages/grounding
