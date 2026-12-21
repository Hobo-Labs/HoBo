#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
TIMEFORMAT='%3R %3U %3S'
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
cache="${XDG_CACHE_HOME:-$HOME/.cache}/hobo/verification"
native="$cache/tlc-rs-0.4.0"
printf '%s  %s\n' b320cf6f806ccbdd82d4819b239f9146b7f7c7c8cda57da574699d2628cdd6e1 "$native" | sha256sum -c --status
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
if (( $# == 0 )); then
 mapfile -t candidates < <(git ls-files '*.tla')
 set --
 for candidate in "${candidates[@]}"; do
  if [[ -f "${candidate%.tla}.cfg" ]]; then set -- "$@" "$candidate"; fi
 done
 if (( $# == 0 )); then echo 'No tracked model pairs found' >&2; exit 1; fi
fi

measure() {
 local label=$1 status=0
 shift
 { time timeout -k 1 "${MODEL_BENCH_SECONDS:-18}" "$@" -workers 1 -fp 0 -lncheck final -metadir "$label-states" -config "$cfg" "$model" >"$label.log" 2>&1; } 2>"$label.time" || status=$?
 if (( status != 0 )) || ! grep -qF 'Model checking completed. No error has been found.' "$label.log"; then
  printf '%s failed on %s (status %s)\n' "$label" "$spec" "$status" >&2
  return 1
 fi
 sed -nE 's/^([0-9]+) states generated, ([0-9]+) distinct states found, 0 states left on queue[.]$/\1 \2/p' "$label.log" >"$label.count"
 [[ -s "$label.count" ]]
}

for spec in "$@"; do
 model=$(basename "$spec")
 cfg="${model%.tla}.cfg"
 dir=$(mktemp -d "$scratch/model.XXXXXXXX")
 cp "$spec" "${spec%.tla}.cfg" "$dir"
 (
  cd "$dir"
  export XDG_CACHE_HOME="$scratch/empty"
  measure original node "$root/tools/model-check/src/model-check.mts" || exit 0
  measure rust "$native" || exit 0
  if ! cmp -s original.count rust.count; then
   echo "State count mismatch for $spec" >&2
   exit 1
  fi
  key=$({ cat "$model"; printf '\0'; cat "$cfg"; } | sha256sum | cut -d' ' -f1)
  paste original.count original.time rust.time | awk -v spec="$spec" -v key="$key" '
   $3 >= 2*$6 && ($4+$5) >= 2*($7+$8) {
    printf "%s\t%s\t%s\t%s\t%.0f\t%.0f\t%.0f\t%.0f\n",key,spec,$1,$2,1000*$3,1000*($4+$5),1000*$6,1000*($7+$8)
   }'
 )
done
