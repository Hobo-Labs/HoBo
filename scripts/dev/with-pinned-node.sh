#!/usr/bin/env sh
set -eu
root=$(CDPATH='' cd "$(dirname "$0")/../.." && pwd)
. "$root/scripts/lib/pinned-node.sh"
use_pinned_node "$root" with-pinned-node || exit 2
exec "$@"
