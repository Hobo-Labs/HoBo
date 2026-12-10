#!/usr/bin/env bash
set -euo pipefail

LIST=()
list_output="${SCRIPTS_TESTS_LIST:-${SCRIPTS_TESTS_PLAN:-}}"
if [ -n "$list_output" ]; then
	rm -f "$list_output"
	LIST=(--list="$list_output")
fi

if [[ "${CI_BASE:-}" =~ ^[0-9a-f]{40}$ ]] && git cat-file -e "${CI_BASE}^{commit}" 2>/dev/null; then
	BASE="$CI_BASE"
elif [ "$EVENT_NAME" = "merge_group" ]; then
	if [ -z "${MERGE_GROUP_BASE_SHA:-}" ]; then
		echo "Merge-group base is missing; running the scripts lane"
		exit 0
	fi
	if ! git cat-file -e "${MERGE_GROUP_BASE_SHA}^{commit}" 2>/dev/null; then
		git fetch --no-tags --depth=1 origin "$MERGE_GROUP_BASE_SHA"
		git cat-file -e "${MERGE_GROUP_BASE_SHA}^{commit}"
	fi
	BASE="$MERGE_GROUP_BASE_SHA"
elif git rev-parse --verify --quiet HEAD^2 >/dev/null; then
	BASE="$(git rev-parse HEAD^1)"
else
	echo "No base to compare with; running the scripts lane"
	exit 0
fi
SELECTION="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/scripts-test-selection.mts"
status=0
git diff --name-only --no-renames "$BASE" HEAD \
	| node --experimental-strip-types --no-warnings "$SELECTION" --promotion "${LIST[@]}" || status=$?
if [ "$status" -eq 78 ]; then
	echo "No scripts test reads, imports or is this change; skipping the scripts lane"
	exit 78
fi
if [ "$status" -ne 0 ]; then
	if [ -n "$list_output" ]; then rm -f "$list_output"; fi
	echo "Scripts-test selection failed; running every integration scripts test"
fi
exit 0
