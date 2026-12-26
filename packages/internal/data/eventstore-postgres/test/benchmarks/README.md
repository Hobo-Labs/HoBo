# Database comparisons

Run these manually on a disposable PostgreSQL database. Each process creates
and drops random schemas. Build `@hobo/data-eventstore-postgres` with its
dependencies first. Use Node 24 and set `HOBO_TEST_POSTGRES_URL` to a direct
connection. Run here with local dependencies isolated from the workspace.

```sh
npm install --prefix . --no-save --package-lock=false \
  pg@8.23.1 postgres@3.4.11 pg-copy-streams@7.0.0 \
  drizzle-orm@0.44.7 knex@3.3.0 kysely@0.28.21 \
  typeorm@0.3.31 sequelize@6.37.8 \
  @prisma/orm-postgres@8.0.1 @prisma/orm-framework@8.0.1 \
  @prisma/orm-family-sql@8.0.1 @prisma/orm-target-postgres@8.0.1 \
  @prisma/orm-toolchain@8.0.1 temporal-polyfill@1.0.8 \
  @types/pg@8.23.1 @types/pg-copy-streams@1.2.5
../../../../../../node_modules/.bin/tsc --ignoreConfig --noEmit --skipLibCheck --target esnext --module nodenext --strict --noUncheckedIndexedAccess --types node compare.mts full.mts
node compare.mts --smoke
node full.mts --smoke
node compare.mts
node full.mts
```

## Reading the results

Each JSON line reports one round's p50 and p95 in milliseconds. Take the
median across three rounds for each combination of test, name, size, bytes
and writer count. Use smoke mode for correctness only.

- `compare.mts` measures SQL generation separately from execution on the
  migrated 18-column event table. Compilation uses five warmups and 30
  samples. Indexed inserts use three warmups and 20 samples. Each implementation
  reads back its first warmup batch for field equality. The final count checks
  for missing writes. This excludes journal locking, sequencing and notification.
- `full.mts` runs the actual journal and substitutes the event insert on
  the same connection, or uses Postgres.js for the transaction. Five warmups
  precede 30 samples. The 16-event case times four concurrent appends to
  separate streams. All other cases have one writer. Each stream is read
  back to verify sequence and payload. The comparison inherits the built
  store's grouping behavior. On a row-at-a-time build the alternatives also
  run once per row. Statement names here assume a dedicated pool per schema.

On Linux with Node 24.19.0 and PostgreSQL 16.14 on loopback, the 256-row,
128-byte body fixture produced these median times in ms. The insert column
includes generation. Local timings on a shared machine vary with load.

| Method | Compile | Indexed insert |
| --- | ---: | ---: |
| Parameterized VALUES | 0.128 | 7.76 |
| Named pg | — | 5.88 |
| UNNEST | — | 6.42 |
| Postgres.js | — | 6.48 |
| COPY CSV | — | 6.01 |
| Knex | 0.901 | 12.18 |
| Kysely | 0.603 | 8.83 |
| Drizzle | 12.461 | 22.15 |
| TypeORM | 6.090 | 17.01 |
| Prisma createAndCount | — | 42.78 |
| Sequelize bulkCreate | — | 12.71 |

The gap between fixed VALUES and Drizzle fell from 97× in generation to
2.85× in execution. Named statements reuse a plan on one connection.
Check pooler support and schema isolation before adopting them.

## Other application workloads

[Historical round medians](scenario-rounds.csv) came from revision
`e7e90647b3606039b8d82da3670047b51f1e7c8f` before the workspace moves.
These are separate adapter experiments with file SQLite, PostgreSQL 16.14
and pgrust 0.4 beta heap storage. Each round used three warmups and 15
measurements with rotating engine order. The scripts above cover the
event store only.

- Dataset snapshots read all 512 records across three tenants and verified
  keys and canonical digests. Increasing page size from 16 to 256 reduced
  PostgreSQL time from 10.63 to 4.53 ms at the cost of larger buffers.
- SQL replay compared 64 distinct upserts in one transaction. A prepared
  multi-row statement took 2.45 ms versus 16.35 ms for serial writes.
  Repeated keys and interleaved deletes require separate handling.
- CI intake merged webhook and pull deliveries for 18 jobs, verifying both
  delivery IDs and 36 events. Budget reads validated balances and sequence
  at zero, 16 and 64 reservations. At 64 the PostgreSQL fetch took 2.82 ms,
  decoding took 13.89 ms and reconstruction took 13.05 ms in separate probes.
  A faster driver alone leaves most of that cost in the application.
