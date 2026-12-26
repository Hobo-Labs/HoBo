`wit-surface.consumer.pact.json` records the pinned interfaces the runtime
imports through the `hobo:sdk` aggregate world.
`test/wit-surface.pact.test.ts` replays it: it reads the vendored world, checks
every vendored file against `wit-lock.json` and resolves each import to its pin.

`pacts/wit-contract-registry.pact.json` records the lock, digest-mismatch and
surface-comparison answers checked in `test/wit-toolchain.test.ts`.
