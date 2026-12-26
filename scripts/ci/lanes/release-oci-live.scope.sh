#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/release-images.sh"
release_image_scope --docker
release_image_shards --docker 2
