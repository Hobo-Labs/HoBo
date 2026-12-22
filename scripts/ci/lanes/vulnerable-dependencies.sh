#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/bases.sh"
BASE="$(lane_pr_base)"
node --experimental-strip-types --no-warnings scripts/ci/dependency-advisories.mts --base="$BASE"
