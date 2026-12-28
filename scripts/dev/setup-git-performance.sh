#!/usr/bin/env bash
set -u
command -v git >/dev/null || exit 0
unset GIT_DIR GIT_COMMON_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
[[ -e .git ]] && git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0

set_default() {
	if ! git config --get "$1" >/dev/null; then
		git config --local "$1" "$2" || echo "Could not set $1" >&2
	fi
}

set_default checkout.workers 0
if ! git config --get core.untrackedCache >/dev/null && git update-index --test-untracked-cache; then
	set_default core.untrackedCache true
fi

if git config --get-regexp '^remote\..*\.promisor$' >/dev/null; then
	exit 0
fi
set_default fetch.writeCommitGraph true
[[ $(git config --bool --get fetch.writeCommitGraph) == true ]] || exit 0
if [[ $(git config --bool --get core.commitGraph) != false ]] && git rev-parse --verify -q HEAD >/dev/null; then
	GIT_NO_LAZY_FETCH=1 git commit-graph write --reachable --changed-paths --split ||
		echo "Skipping optional Git commit graph" >&2
fi
