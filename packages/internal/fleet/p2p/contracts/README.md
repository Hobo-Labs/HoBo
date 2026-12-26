# Contracts

This package keeps no Pact file here. `test/contracts/session.pact.test.ts`
holds the bytes two devices exchange to open a session:
the protocol name, the first frame and the answer that admits it. Devices of
different releases meet here, so a change to any of them is a new protocol.
It generates its Pact in a temporary directory on each run and verifies the real
code against it.

`api.snapshot.d.ts`, when present, is the emitted declaration of the package's
frozen entry points, written by `scripts/dev/emit-fleet-contracts.mts --write` and
compared by `--check`; only the coordinator changes it.
