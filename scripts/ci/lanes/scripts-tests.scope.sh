#!/usr/bin/env bash
set -euo pipefail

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
changed="$(git diff --name-only "$BASE" HEAD)"
if grep -qE '^(scripts|test|\.github)/' <<<"${changed}"; then
	exit 0
fi
echo "Nothing under scripts/, test/ or .github/ changed; skipping the scripts lane"
exit 78
