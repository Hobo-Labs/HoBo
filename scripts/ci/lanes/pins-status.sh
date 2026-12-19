#!/usr/bin/env bash
set -euo pipefail
node --experimental-strip-types scripts/dev/bootstrap-siblings.mts --status --offline
