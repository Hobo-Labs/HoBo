#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

script="${BASH_SOURCE[0]}"
[[ $script == */* ]] || script="./$script"
root="$(CDPATH='' cd "${script%/*}/../.." && pwd)"
cache="${XDG_CACHE_HOME:-$HOME/.cache}/hobo/nix-tools"
platform="$(uname -sm)"
if [[ $cache != /* || $platform != Linux\ * ]]; then
	echo "HoBo Nix tools require Linux and an absolute cache directory" >&2
	exit 1
fi

profile_inputs() {
	cd "$root"
	sha256sum scripts/dev/nix-tools.sh mise.toml mise.lock
	find .mise/locks -type f -exec sha256sum {} + | LC_ALL=C sort
}

inputs="$(profile_inputs)"
key="$(sha256sum <<< "$platform $inputs")"
profile="$cache/${key%% *}"
declare -A locks=()
mapfile -t lines < "$root/mise.lock"
name=""
for line in "${lines[@]}"; do
	if [[ $line == "[[tools."* ]]; then
		name=""
		if [[ $line =~ ^\[\[tools\.([a-z0-9-]+)\]\]$ ]]; then
			name="${BASH_REMATCH[1]}"
		fi
	fi
	if [[ -n $name ]]; then locks[$name]+="$line"$'\n'; fi
done
(("${#locks[@]}" > 0))

ready() {
	local tool
	for tool in "${!locks[@]}"; do
		[[ -f "$profile/bin/$tool" && -x "$profile/bin/$tool" ]] || return 1
	done
}

tool_keys() {
	cd "$1"
	local tool record
	for tool in "${!locks[@]}"; do
		{
			printf '%s\n' "$platform" "${locks[$tool]}"
			while IFS= read -r record; do
				case "${record#*  }" in
					scripts/dev/nix-tools.sh|mise.toml|.mise/locks/"$tool"/*) printf '%s\n' "$record" ;;
				esac
			done <<< "$inputs"
		} > "./$tool"
	done
	sha256sum ./*
}

executable_in() {
	[[ $2 != /* && /$2/ != */../* && -f $1/$2 && -x $1/$2 ]]
}

populate() (
	umask 077
	mkdir -p "$profile" "$cache/roots"
	exec 9>"$cache/lock"
	flock 9
	if ready; then return; fi
	cd "$root"
	mise install --locked >&2
	local tool dir binary path store_root staging keys hash current relative
	current="$(profile_inputs)"
	[[ $current == "$inputs" ]]
	staging="$(mktemp -d "$profile/staging.XXXXXXXX")"
	trap 'rm -rf "$staging"' EXIT
	mkdir "$staging/bin" "$staging/keys"
	keys="$(tool_keys "$staging/keys")"
	while read -r hash tool; do
		tool="${tool#./}"
		store_root="$cache/roots/$hash"
		if [[ ! -f $store_root.bin ]] ||
			! IFS= read -r -d '' relative < "$store_root.bin" ||
			! executable_in "$store_root" "$relative"; then
			dir="$(mise where "$tool")"
			binary="$(mise which "$tool")"
			relative="${binary#"$dir/"}"
			if [[ $dir != /* || $binary != "$dir/"* ]] || ! executable_in "$dir" "$relative"; then
				echo "Expected $tool in its pinned mise installation" >&2
				exit 1
			fi
			if ! executable_in "$store_root" "$relative"; then
				path="$(nix --extra-experimental-features nix-command store add --name "$tool" "$dir")"
				nix-store --realise --add-root "$store_root" "$path" >/dev/null
			fi
			executable_in "$store_root" "$relative"
			printf '%s\0' "$relative" > "$store_root.bin"
		fi
		ln -s "$store_root/$relative" "$staging/bin/$tool"
		[[ -x "$staging/bin/$tool" ]]
	done <<< "$keys"
	current="$(profile_inputs)"
	[[ $current == "$inputs" ]]
	if [[ -d $profile/bin ]]; then
		mv "$profile/bin" "$staging/old"
	fi
	mv "$staging/bin" "$profile/bin"
)

if ! ready; then populate; fi
if (( $# )); then
	export PATH="$profile/bin:$PATH"
	exec "$@"
fi
printf '%s\n' "$profile/bin"
