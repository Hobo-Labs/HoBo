#!/usr/bin/env bash
set -euo pipefail

node --experimental-strip-types --no-warnings scripts/ci/stale-base.mts --merge-group
