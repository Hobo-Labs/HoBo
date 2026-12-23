# Data-plane pact inventory

This file lists every pact held under `packages/internal/data` and
`packages/internal/providers/data`, and says what each one proves. Update the
row in the pull request that adds, removes or changes how a pact is replayed.

A pact is **verified** when a test sends its recorded requests to the real
provider side and compares the answers. It is **consumer-only** when a test
drives HoBo's client from recorded answers: that proves what HoBo sends and how
it reads a reply, and nothing about what the provider does.

## Verified against an adapter

Paths are relative to the package. A lane marked live needs a server; without
one it skips and names the reason. In CI:

- The `Live data engines` job supplies MongoDB.
- The `Live Valkey over RESP` job supplies Valkey for the `data/kv` rows, and
  fails if one of those tests is skipped.
- `data/eventstore-postgres` starts its own PostgreSQL container in the ordinary
  workspace tests. No check fails if that container is missing.

| Pact | Provider side in the test | Test |
| --- | --- | --- |
| `data/core` `engine-spi` | The reference engine | `test/pact.test.ts` |
| `data/core` `migration-selector` | The selector itself | `test/pact.test.ts` |
| `data/cqrs` `eventstore-append-boundary` | The `@hobo/runtime-local` event store | `contracts/consumer/data-boundaries.test.ts` |
| `data/cqrs` `projection-sink-boundary` | The projection over the same store | `contracts/consumer/data-boundaries.test.ts` |
| `data/events` `subscription-gateway-boundary` | The reactor over the local store and streamer | `contracts/consumer/events-boundaries.test.ts` |
| `data/eventstore-postgres` `eventstore-boundary` | A PostgreSQL event store (live) | `contracts/provider/eventstore-boundary.provider.test.ts` |
| `data/eventstore-sqlite` `journal-boundary` | `SqliteJournal` | `contracts/provider/journal-boundary.test.ts` |
| `data/kv` `kv-redis-executor` | The in-memory store, and Valkey or Redis over RESP (live) | `test/kv-redis-pact.test.ts`, `test/ephemeral-resp.test.ts` |
| `data/kv` `ephemeral-state-executor` | The in-memory store, and Valkey or Redis over RESP (live) | `test/ephemeral-pact.test.ts`, `test/ephemeral-resp.test.ts` |
| `data/mongodb` `mongo-executor` | The in-memory executor, and a MongoDB replica set (live) | `test/executor-contract.test.ts`, `test/live.test.ts` |
| `data/postgres` `postgres-conformance` | The conformance runner, capability selection and the `pg_dump` planner | `test/conformance-pact.test.ts` |
| `data/postgres` `postgres-fleet` | The assignment resolver and an in-memory replica | `test/fleet-contract.test.ts` |
| `data/sqlite` `sqlite-dual-run` | The SQLite dual-run port | `test/data-dual-port.test.ts` |
| `providers/data/convex` `provider-convex-boundary` | The Convex provider | `test/provider-boundary-pact.test.ts` |
| `providers/data/drizzle` `schema-diff-engine` | The Drizzle adapter | `test/schema-diff-pact.test.ts` |
| `providers/data/node-sqlite` `sqlite-provider-port` | `node:sqlite` | `contracts/provider.test.ts` |
| `providers/data/planetscale` `planetscale-alchemy` | The branch planner | `test/branch-plan-pact.test.ts` |
| `providers/data/turso` `libsql-ephemeral-state` | A local libSQL database | `test/statement-pact.test.ts` |
| `providers/data/wasm-sqlite` `sqlite-provider-port` | The SQLite WebAssembly build | `contracts/provider.test.ts` |

Two of these check less than they record. The `projection-sink-boundary` test
compares the row total and the source sequence, not the recorded tenant or
`data.Changed` event type. The `subscription-gateway-boundary` test compares the
pushed sequence and result count, not the recorded `202` answer.

## Consumer-only

| Pact | What answers in the test | Test |
| --- | --- | --- |
| `data/postgres` `postgres-engine-executor` | A recorded executor | `test/engine-binding.test.ts` |
| `data/postgres` `postgres-native-transfer` | A recorded executor | `test/engine-native.test.ts` |
| `providers/data/convex` `provider-convex-management` | Recorded Management API replies | `test/cloud-deployment-resolver.test.ts` |
| `providers/data/neon` `provider-neon-boundary` | Recorded claimable Postgres API replies | `test/api.test.ts` and others through `test/harness.ts` |
| `providers/data/neon` `provider-neon-management` | Recorded Management API replies | `test/managed-postgres.test.ts` |
| `providers/data/object-r2` `r2-origin` | Recorded S3 API replies | `test/r2-pact.test.ts`, `test/r2-object.test.ts` |
| `providers/data/prisma-postgres` `provider-prisma-postgres-create-db` | A stub process that prints a recorded document | `test/contract.test.ts` |
| `providers/data/upstash` `provider-upstash-blob-credentials` | Recorded credential service replies | `test/blob-credentials.test.ts`, `test/blob-immutable-journal.test.ts` |
| `providers/data/upstash` `provider-upstash-start-redis` | Recorded replies | `test/contract.test.ts`, `test/transport-guard-policies.test.ts` |
| `providers/data/vercel-blob` `vercel-blob-ephemeral-state` | Recorded replies, and a local emulator rather than Vercel | `test/blob-pact.test.ts` |

The two PostgreSQL executor pacts are not replayed against a server. The live
suites `engine-live.test.ts` and `native-live.test.ts` run the same engine
against PostgreSQL, so the SQL is exercised there without being compared with
the recorded answers.

The other consumer-only pacts describe vendor services. No test in this
repository replays one against its vendor.

## Not a pact

Hosted PostgreSQL replication and event quarantine have no pact. Their lanes and
status are in the
[live provider matrix](../../../../../docs/reference/live-provider-matrix.md).
