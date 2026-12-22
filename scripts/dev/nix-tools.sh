#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cache="${XDG_CACHE_HOME:-$HOME/.cache}/hobo/nix-tools"
if [[ $cache != /* || $(uname -s) != Linux ]]; then
	echo "HoBo Nix tools require Linux and an absolute cache directory" >&2
	exit 1
fi

inputs() {
	uname -m
	sha256sum scripts/dev/nix-tools.sh
}

profile_key() (
	cd "$root"
	{
		inputs
		sha256sum mise.toml mise.lock
		find .mise/locks -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
	} | sha256sum | cut -d' ' -f1
)

tool_key() {
	{
		inputs
		awk -v name="$1" '/^\[\[tools\./ {selected = ($0 == "[[tools." name "]]")} selected' mise.lock
		if [[ -d .mise/locks/$1 ]]; then
			find ".mise/locks/$1" -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
		fi
	} | sha256sum | cut -d' ' -f1
}

key="$(profile_key)"
profile="$cache/$key"
mapfile -t tools < <(sed -n 's/^\[\[tools\.\([a-z0-9-]*\)\]\]$/\1/p' "$root/mise.lock" | LC_ALL=C sort -u)
(("${#tools[@]}" > 0))

ready() {
	local tool
	for tool in "${tools[@]}"; do
		[[ -x "$profile/bin/$tool" ]] || return 1
	done
}

populate() (
	umask 077
	mkdir -p "$profile" "$cache/roots"
	exec 9>"$cache/lock"
	flock 9
	if ready; then return; fi
	cd "$root"
	mise install --locked >&2
	local tool dir binary path store_root staging
	staging="$(mktemp -d "$profile/bin.XXXXXXXX")"
	trap 'rm -rf "$staging"' EXIT
	for tool in "${tools[@]}"; do
		dir="$(mise where "$tool")"
		binary="$(mise which "$tool")"
		if [[ $binary != "$dir/"* || ! -x $binary ]]; then
			echo "Expected $tool in its pinned mise installation" >&2
			exit 1
		fi
		store_root="$cache/roots/$(tool_key "$tool")"
		if [[ ! -x "$store_root/${binary#"$dir/"}" ]]; then
			path="$(nix --extra-experimental-features nix-command store add --name "$tool" "$dir")"
			nix-store --realise --add-root "$store_root" "$path" >/dev/null
		fi
		ln -s "$store_root/${binary#"$dir/"}" "$staging/$tool"
		[[ -x "$staging/$tool" ]]
	done
	[[ $(profile_key) == "$key" ]]
	if [[ -d $profile/bin ]]; then
		mv "$profile/bin" "$staging.old"
	fi
	mv "$staging" "$profile/bin"
	trap - EXIT
	if [[ -d $staging.old ]]; then rm -rf "$staging.old"; fi
)

if ! ready; then populate; fi
if (( $# )); then
	export PATH="$profile/bin:$PATH"
	exec "$@"
fi
printf '%s\n' "$profile/bin"
