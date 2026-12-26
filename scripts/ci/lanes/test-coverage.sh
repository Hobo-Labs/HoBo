#!/usr/bin/env bash
set -euo pipefail

parts=12
shard="${LANE_SHARD:?LANE_SHARD is required}"
reports=.tmp/coverage-reports

if ((shard == parts)); then
	for ((part = 0; part < parts; part++)); do
		[ -s "$reports/$part.json" ] || {
			echo "::error::coverage shard $part left no report"
			exit 1
		}
	done
	pnpm run test:coverage --merge-reports="$reports" --reporter=dot --silent
	exit
fi

pnpm run build
PLAYWRIGHT_CHROMIUM_PATH="$(bash scripts/ci/chromium.sh)"
export PLAYWRIGHT_CHROMIUM_PATH
pnpm run test:coverage --shard="$((shard + 1))/$parts" \
	--reporter=dot --reporter=blob --outputFile.blob="$reports/$shard.json"
