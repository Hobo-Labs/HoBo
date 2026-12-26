#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/bases.sh"

if [ "${EVENT_NAME:-}" != "pull_request" ]; then
	echo "The pull request already ran these tests, and the nightly suite runs them all" >&2
	exit 78
fi
base="$(lane_pr_base)"
status=0
reached="$(git diff --name-only --no-renames "$base" HEAD |
	node --experimental-strip-types --no-warnings scripts/ci/scripts-test-selection.mts --reached)" || status=$?
if [ "$status" -eq 78 ]; then
	echo "No scripts test reads or imports a changed file" >&2
elif [ "$status" -eq 0 ]; then
	echo "$(wc -l <<<"$reached") scripts test(s) reached" >&2
fi
exit "$status"
