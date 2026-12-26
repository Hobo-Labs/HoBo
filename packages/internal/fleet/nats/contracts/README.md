# Contracts

This package keeps no Pact file here. `test/contracts/callout.pact.test.ts`
holds what `nats-server` gets when it asks the auth callout
about a connection: the claims of an admitted device and the reason for each
refusal.
It generates its Pact in a temporary directory on each run and verifies the real
code against it.

`api.snapshot.d.ts`, when present, is the emitted declaration of the package's
frozen entry points, written by `scripts/dev/emit-fleet-contracts.mts --write` and
compared by `--check`; only the coordinator changes it.
