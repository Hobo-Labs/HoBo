#!/usr/bin/env sh
matches_node_pin() {
	case "${1#v}" in
	"$2" | "$2".*) return 0 ;;
	esac
	return 1
}

use_pinned_node() {
	if [ -z "${CI:-}" ] && [ -d "$1/node_modules" ]; then
		export NODE_COMPILE_CACHE="${NODE_COMPILE_CACHE:-$1/node_modules/.cache/node-compile-cache}"
	fi
	node_pin=$(sed -n '/^\[tools\]/,/^\[/s/^node = "\([0-9.]*\)"$/\1/p' "$1/mise.toml")
	if [ -z "$node_pin" ]; then
		echo "$2: $1/mise.toml pins no Node version under [tools]." >&2
		return 1
	fi
	path_node_version=$(cd / && node --version 2>/dev/null) || path_node_version=
	if matches_node_pin "$path_node_version" "$node_pin"; then return 0; fi
	for mise_command in "${MISE_INSTALL_PATH:-}" mise "${HOME:-}/.local/bin/mise"; do
		if ! command -v "$mise_command" >/dev/null 2>&1; then continue; fi
		mise_node=$(
			cd "$1" &&
				MISE_TRUSTED_CONFIG_PATHS="$1${MISE_TRUSTED_CONFIG_PATHS:+:$MISE_TRUSTED_CONFIG_PATHS}" \
					"$mise_command" which node 2>/dev/null
		) || continue
		mise_node_version=$("$mise_node" --version 2>/dev/null) || continue
		if matches_node_pin "$mise_node_version" "$node_pin"; then
			PATH="${mise_node%/*}:$PATH"
			export PATH
			return 0
		fi
	done
	echo "$2: found ${path_node_version:-no Node} on PATH, but mise.toml pins Node $node_pin and mise has no installed copy; run bash scripts/dev/bootstrap.sh --project-only, then retry." >&2
	return 1
}
