#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/bases.sh"

BASE="$(lane_scope_base)" || BASE=""
needed=true
if [ -n "$BASE" ] && git cat-file -e "${BASE}^{commit}" 2>/dev/null; then
	answer="$(git diff --name-only "$BASE" HEAD |
		node --experimental-strip-types --no-warnings scripts/ci/state-machine-scope.mts)" || answer=""
	if [ "$answer" = "false" ]; then needed=false; fi
fi
if [ "$needed" = "false" ]; then
	echo "state-machine verification needed: false"
	exit 78
fi
echo "state-machine verification needed: true"
