# Contracts

This package keeps no Pact file here. Its HTTP API is recorded in
`packages/internal/fleet/core/contracts/fleet-authority.pact.json` and replayed by
`test/contracts/fleet-authority.pact.provider.test.ts`. The events it publishes
for the status page are held by `test/contracts/status-feed.pact.test.ts`, which
generates its Pact in a temporary directory on each run.

`api.snapshot.d.ts`, when present, is the emitted declaration of the package's
frozen entry points, written by `scripts/dev/emit-fleet-contracts.mts --write` and
compared by `--check`; only the coordinator changes it.
