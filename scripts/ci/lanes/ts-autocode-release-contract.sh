#!/usr/bin/env bash
set -euo pipefail
node --import tsx --test scripts/test/ts-autocode-consumer-surface.test.ts
