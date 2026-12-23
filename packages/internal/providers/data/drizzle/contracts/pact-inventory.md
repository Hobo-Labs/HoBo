# @hobo/data-drizzle PACT inventory

This package is pure: it holds no connection, opens no socket, and shells out to
nothing. Its one boundary is the `SchemaDiffEngine` port in `@hobo/core`, which
a migration consumer (`@hobo/trails`) drives. The pact records that boundary
in HTTP shape — the shape the contract harness speaks — including the two
refusals, because a fail-closed answer is part of the contract and not an
incident.

| Boundary | Consumer | Provider | Protocol | Pact file/test | Provider verification | Mock used | Status |
|----------|----------|----------|----------|----------------|----------------------|-----------|--------|
| Schema-diff engine (ingest / diff / emit SQL) | @hobo/trails | @hobo/data-drizzle | in-process HTTP-shaped | `pacts/schema-diff-engine.pact.json` | executed — `test/schema-diff-pact.test.ts` replays every interaction against `ingestDrizzleSchema` and `createDrizzleDiffEngine` | none | verified |
