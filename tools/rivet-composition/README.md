# `@hobo/rivet-composition`

Private, test-only workspace that bundles composed applications with Alchemy,
starts a local Rivet engine, and runs them as Rivet actors with real storage
and messaging bindings. It exports nothing and no workspace depends on it. CI
runs it in the `runtime` suite of `.github/workflows/pricing-ci.yml`, and
`scripts/ci/ci-lanes.mts` adds its manifest to that lane's dependency scope.

## Contents

- `src/contract.ts`: loads the single interaction from
  `contracts/boundary.pact.json` (a composed run exits with status 0 and prints
  `rivet-composed-live-ok`).
- `data-models/composition_run.{cue,proto}`: the composition run record.
- `test/rivet-composed-bundle.mts`: `buildComposedPool`, which bundles an entry
  file with `alchemy/Bundle/Bundle` into `node.mjs`.
- `test/rivet-engine.mts`: `startEngine`, which starts the `rivetkit` engine
  binary on random free ports below the kernel's ephemeral range, which no
  `listen(0)` call or outbound socket on the host is handed, and above port
  10080, the last port `fetch` refuses to call. It returns the
  engine only after the engine's own log reports its guard port and an
  authenticated `GET /namespaces` answers 200. An engine that exits during
  startup or logs `AddrInUse` is stopped and started again on fresh ports, up
  to three times.
- `test/alchemy-home.setup.ts`: points `ALCHEMY_HOME` at a temporary profile
  for the test run through `environmentOverlay()` from
  `@hobo/core/scoped-overlay`.
- `test/rivet-composed-live.test.ts`: a matrix of `web` and `ui` applications
  with queue, topic, key-value, data and bucket bindings switched on and off.
- `test/rivet-composed-live.mjs`: the child each case runs. It plans the
  application through the Alchemy IaC provider, then starts the bundled pool.
  The provider's source fence hashes what the pool deploys: the bundled
  `node.mjs` in the test's private directory, its entry and fixture sources,
  and any compiled component. It never hashes workspace `dist/` files: a
  concurrent build rewrites those in place, and a fence that re-read them
  failed planning with `PLAN_UNAVAILABLE`, `RIVET_SOURCE_UNVERIFIED` or
  `SOURCE_FENCE_UNVERIFIED` although the deployed bundle had not changed.
- `test/rivet-composed-storage-component.test.ts`: builds a WebAssembly
  component against the WIT packages in `packages/internal/runtime/wit/`, found
  with `repoPath` from `@hobo/repo-root`, with
  `componentize-qjs` and `@bytecodealliance/jco-transpile`, then runs it
  through Rivet actors.
- `test/fixtures/`: entry files the tests bundle.

## Scripts

- `pnpm --filter @hobo/rivet-composition typecheck`: `tsrs --noEmit`.
- `pnpm --filter @hobo/rivet-composition test`: builds dependencies and
  typechecks (`pretest`), then runs `vitest run`.
- `pnpm --filter @hobo/rivet-composition lint`: Biome lint of this package.

## Related

- [`@hobo/runtime-rivet`](../../packages/internal/providers/runtime/rivet)
- [`@hobo/iac-alchemy-rivet`](../../packages/internal/providers/iac/alchemy-rivet)
- [`@hobo/runtime-core`](../../packages/internal/runtime/core)
- [`@hobo/runtime-wit`](../../packages/internal/runtime/wit)
- [`@hobo/bindles`](../../packages/internal/core/bindles)

Its Vitest configs import the shared settings from the root `vitest.config.ts`
or `vitest.core.config.ts`, never from the repository's `scripts/` through `../`.
