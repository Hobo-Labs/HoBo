#!/usr/bin/env bash
source "$(dirname "${BASH_SOURCE[0]}")/bases.sh"

release_images() {
	local base
	if [ "${EVENT_NAME:-}" = "workflow_dispatch" ]; then
		if [ "$1" = "--docker" ]; then shift; fi
		HOBO_CHECK_BASE=HEAD^1 node --no-warnings scripts/release/release-oci-affected.mts --all "$@"
		return
	fi
	base="$(lane_pr_base)"
	if [ "$1" = "--staging" ] && ! git diff --quiet "$base" HEAD -- \
		'scripts/ci/lanes/release-staging.*' \
		scripts/ci/lanes/lib/release-images.sh \
		scripts/release/stage-affected-release-images.mts; then
		HOBO_CHECK_BASE="$base" node --no-warnings scripts/release/release-oci-affected.mts --all "$@"
		return
	fi
	HOBO_CHECK_BASE="$base" node --no-warnings scripts/release/release-oci-affected.mts --explain "$@"
}

release_image_scope() {
	local images
	images="$(release_images "$1" --shard=0/1)"
	if [ -z "$images" ]; then
		echo "no release image needs this check"
		exit 78
	fi
	echo "release images to check: ${images}"
}

release_image_shards() {
	local index shards=""
	for ((index = 0; index < $2; index++)); do
		if [ -n "$(release_images "$1" "--shard=$index/$2")" ]; then shards+="${shards:+, }$index"; fi
	done
	echo "shards=[${shards}]"
}
