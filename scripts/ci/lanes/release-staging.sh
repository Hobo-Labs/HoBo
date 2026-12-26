#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/release-images.sh"
read -r -a images <<<"$(release_images --staging --shard=0/1)"
if [ "${#images[@]}" -eq 0 ]; then exit 0; fi
export HOBO_RELEASE_VERSION="pr-check"
node --no-warnings scripts/release/stage-affected-release-images.mts "${images[@]}"
