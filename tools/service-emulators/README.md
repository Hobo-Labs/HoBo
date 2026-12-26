# `@hobo/service-emulators`

Private, test-only workspace that runs application services against the
emulated ports of the `@hobo/testing-core` test harness. It exports nothing
and no workspace depends on it.

## Contents

- `src/contract.ts`: loads the single interaction from
  `contracts/boundary.pact.json` (a signed `workflow_job` webhook is accepted
  with HTTP 202).
- `data-models/relay_acceptance.{cue,proto}`: the relay acceptance record.
- `test/service-emulators.test.ts`:
  - runs the CI relay handler from `@hobo/ci-gh-actions` against a
    queue-backed test application built with `createTestHarness`;
  - runs `runMessagingConformance` from `@hobo/testing-conformance` against
    ports supplied by the harness, with `createTopicEmulator` as the topic
    emulator.
- `test/opensesame-aws-emulator.test.ts` (opt-in): runs the `@hobo/cloud-aws`
  DynamoDB resolver with `createOpenSesameAwsCredentialResolver` against the
  official [AWS Emulator](https://docs.aws.amazon.com/emulator/latest/userguide/getting-started-linux.html),
  with authentication on. The emulator's STS issues the session through
  `AssumeRole`. The test checks that the session reads the table its role
  allows, that another table is denied, and that a wrong session token or secret
  is refused. A fake helper stands in for OpenSesame's
  `opensesame-credential-process`, so no OpenSesame daemon or AWS account is
  involved.

## Scripts

- `pnpm --filter @hobo/service-emulators test`: builds dependencies
  (`pretest`), then runs `vitest run`. It skips the AWS Emulator test.
- `pnpm --filter @hobo/service-emulators test:aws-emulator`: runs the AWS
  Emulator test. Set `HOBO_AWS_EMULATOR_BIN` when `aws-emulator` is not on
  `PATH`. The `aws-emulator` CI lane runs it with the package that
  `@hobo/yard-aws` pins.
- `pnpm --filter @hobo/service-emulators typecheck`: checks `src` and `test` with
  `tsrs --noEmit`; the root `pnpm run typecheck` and the CI build lanes run it
  through Turborepo.
- `pnpm --filter @hobo/service-emulators lint`: Biome lint of this package.

## Related

- [`@hobo/testing-core`](../../packages/internal/testing/core)
- [`@hobo/testing-conformance`](../../packages/internal/testing/conformance)
- [`@hobo/ci-gh-actions`](../../packages/internal/providers/ci/gh-actions)
- [`@hobo/cloud-aws`](../../packages/internal/providers/cloud/aws)
- [`@hobo/secrets-opensesame`](../../packages/internal/providers/secrets/opensesame)
- [`@hobo/bindles`](../../packages/internal/core/bindles)
- [`@hobo/core`](../../packages/internal/core/kernel)
