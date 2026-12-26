#!/usr/bin/env bash
set -euo pipefail

node --no-warnings scripts/ci/typecheck-dependents.mts run "${CI_BASE:-${MERGE_GROUP_BASE_SHA:-}}"
