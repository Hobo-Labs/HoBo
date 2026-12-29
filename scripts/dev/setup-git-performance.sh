#!/usr/bin/env bash
set -u
command -v git >/dev/null || exit 0
unset GIT_DIR GIT_COMMON_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
[[ -e .git ]] && git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0

configured=$(git config --name-only --get-regexp '^(checkout\.workers|alias\.sparse-review|core\.untrackedcache|remote\..*\.promisor|fetch\.writecommitgraph)$') || [[ $? == 1 ]] || exit 0
has_setting() {
	[[ $'\n'$configured$'\n' == *$'\n'"$1"$'\n'* ]]
}

set_default() {
	git config --local "$1" "$2" || echo "Could not set $1" >&2
}

has_setting checkout.workers || set_default checkout.workers 0
has_setting alias.sparse-review || set_default alias.sparse-review "$(cat <<'ALIAS'
!sparse_review() {
  if [ "$#" -lt 3 ]; then
    echo "usage: git sparse-review <new-path> <ref> <directory>..." >&2
    return 2
  fi
  case "$1" in
    /*) dest=$1 ;;
    *) dest=${GIT_PREFIX:-}$1 ;;
  esac
  rev=$(git rev-parse --verify --end-of-options "$2^{commit}") || return 1
  shift 2
  for dir do
    if [ -z "$dir" ] || [ "$(git cat-file -t "$rev:$dir" 2>/dev/null)" != tree ]; then
      echo "Expected a tracked repository-relative directory: $dir" >&2
      return 2
    fi
  done
  git worktree add --detach --no-checkout -- "$dest" "$rev" &&
    git -C "$dest" sparse-checkout set --cone --sparse-index --skip-checks -- .githooks "$@" &&
    git -C "$dest" checkout --detach HEAD
}; sparse_review
ALIAS
)"
if ! has_setting core.untrackedcache && git update-index --test-untracked-cache; then
	set_default core.untrackedCache true
fi

if [[ $configured == *remote.*.promisor* ]]; then
	exit 0
fi
has_setting fetch.writecommitgraph || set_default fetch.writeCommitGraph true
[[ $(git config --bool --get fetch.writeCommitGraph) == true ]] || exit 0
if [[ $(git config --bool --get core.commitGraph) != false ]] && git rev-parse --verify -q HEAD >/dev/null; then
	GIT_NO_LAZY_FETCH=1 git commit-graph write --reachable --changed-paths --split ||
		echo "Skipping optional Git commit graph" >&2
fi
