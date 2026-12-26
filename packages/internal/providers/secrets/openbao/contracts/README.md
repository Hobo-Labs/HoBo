# `@hobo/secrets-openbao` contracts

Residual OpenBao `SecretsPort` boundary. Consumers are Camps / local Station
hosts that opt into residual OpenBao; the provider is this adapter.

Executable PACT: [`pacts/openbao-secrets-boundary.pact.json`](./pacts/openbao-secrets-boundary.pact.json).

[`test/openbao-pact.test.ts`](../test/openbao-pact.test.ts) replays it. The first
interaction runs the offline port. The other two are requests this package sends
to an OpenBao server: the live port runs against a transport that answers the
recorded responses, and must send the recorded login and KV v2 read.
