#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)-$(uname -m)" != Linux-x86_64 ]]; then
 echo "Native verification currently supports Linux x86_64." >&2
 exit 1
fi
cache="${XDG_CACHE_HOME:-$HOME/.cache}/hobo/verification"
mkdir -p "$cache"
scratch=$(mktemp -d "$cache/install.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT

install_tool() {
 local url=$1 archive=$2 member=$3 digest=$4 target=$5
 if [[ -f "$cache/$target" ]] && printf '%s  %s\n' "$digest" "$cache/$target" | sha256sum -c --status; then return; fi
 curl --proto '=https' --proto-redir '=https' --max-time 120 --retry 2 -fsSL "$url" -o "$scratch/archive"
 printf '%s  %s\n' "$archive" "$scratch/archive" | sha256sum -c --status
 if [[ "$url" == *.zip ]]; then
  unzip -p "$scratch/archive" "$member" >"$scratch/tool"
 else
  tar -xOz -f "$scratch/archive" "$member" >"$scratch/tool"
 fi
 printf '%s  %s\n' "$digest" "$scratch/tool" | sha256sum -c --status
 chmod 755 "$scratch/tool"
 mv "$scratch/tool" "$cache/$target"
}

install_tool \
 https://github.com/samuraisatoshi/tlc-rs/releases/download/v0.4.0/tlc-rs-v0.4.0-x86_64-unknown-linux-gnu.tar.gz \
 3a10523a5f9524e7867e09a24e23e87c5bd4cb1c738b398c8adc03613dabb849 \
 tlc-rs-v0.4.0-x86_64-unknown-linux-gnu/tlc-rs \
 b320cf6f806ccbdd82d4819b239f9146b7f7c7c8cda57da574699d2628cdd6e1 tlc-rs-0.4.0
install_tool \
 https://github.com/SRI-CSL/yices2/releases/download/yices-2.8.0/yices-2.8.0-x86_64-pc-linux-gnu-static-gmp.tar.gz \
 10bf60dd8f96ac357aa168049697bed526a9bf5904906a8d79087ae150a4b2ef \
 yices-2.8.0/bin/yices-smt2 \
 70f6d5fa389678f893cc107de1559a4fc08f9e228934e4104f3eb314c237f143 yices-smt2-2.8.0
if [[ "${1:-}" == --verification-lane ]]; then exit 0; fi
install_tool \
 https://github.com/cvc5/cvc5/releases/download/cvc5-1.5.0/cvc5-Linux-x86_64-static.zip \
 1627d6a1debbb64d1f7ae3659233d8e14e1ac53db22c1f4e5663da8972ddd6a6 \
 cvc5-Linux-x86_64-static/bin/cvc5 \
 f8ddc08a292b0d21ff0ec68371c742c14abe09df3a118ba913ec7e47459b602c cvc5-1.5.0
