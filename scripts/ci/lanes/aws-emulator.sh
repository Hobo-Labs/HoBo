#!/usr/bin/env bash
set -euo pipefail
build_workers=$(node --no-warnings scripts/ci/dependent-tests.mts --build-concurrency)
pnpm exec turbo run build \
  --filter=@hobo/yard-aws \
  --filter=@hobo/economics-pricing \
  --filter=@hobo/economics-broker \
  --filter=@hobo/economics-dispatcher \
  --filter=@hobo/bindles \
  --filter=@hobo/cloud-aws \
  --filter=@hobo/secrets-opensesame \
  --concurrency="$build_workers"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
export HOBO_AWS_EMULATOR_CACHE="${HOBO_AWS_EMULATOR_CACHE:-$scratch/aws-emulator.deb}"
pnpm --filter @hobo/yard-aws run test:aws-emulator
dpkg-deb --extract "$HOBO_AWS_EMULATOR_CACHE" "$scratch/package"
HOBO_AWS_EMULATOR_BIN="$scratch/package/opt/aws-emulator/bin/aws-emulator" \
  timeout 120 pnpm --filter @hobo/cloud-aws run test:emulator
HOBO_AWS_EMULATOR_BIN="$scratch/package/opt/aws-emulator/bin/aws-emulator" \
  timeout 120 pnpm --filter @hobo/service-emulators run test:aws-emulator
