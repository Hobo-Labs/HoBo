#!/usr/bin/env bash
set -euo pipefail
if [ "${EVENT_NAME:-}" = "workflow_dispatch" ] || [ -z "${CI_BASE:-}" ]; then exit 0; fi
if ! git cat-file -e "${CI_BASE}^{commit}" 2>/dev/null; then
	echo "Base ${CI_BASE} is unreachable; building the controller release"
	exit 0
fi
scope="$(git diff --name-only "$CI_BASE" HEAD |
	node --experimental-strip-types --no-warnings scripts/ci/job-scope.mts \
		scripts/ci/lanes/runner-controller-release.sh \
		scripts/ci/lanes/runner-controller-release.scope.sh \
		scripts/ci/lanes/runner-controller-release.json \
		scripts/lib/deps-key.mts \
		scripts/release/runner-controller-build.mts \
		packages/internal/providers/ci/gh-actions/scripts/build-controller-release.mts)"
if [ "$scope" = "run=false" ]; then
	echo "The diff does not reach the runner controller release"
	exit 78
fi
