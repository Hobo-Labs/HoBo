# `@hobo/storage-sqlite`

Driver-neutral SQLite schema initialization, codecs, and commit semantics for HoBo’s
default durable EventStore / runtime journal.

SQLite is the **default engine**, not the public architecture boundary. Callers
depend on `@hobo/core` ports; native (`node:sqlite`) and browser (SQLite WASM +
OPFS) adapters implement a thin `SqliteDriver` and share this package’s SQL +
journal initialization and storage logic.

## Ownership model

One SQLite database file (partition) is owned by one active storage owner at a
time. Scale by partitions, not multi-writer WAL over shared network filesystems.

## Schema version

The current on-disk schema has `PRAGMA user_version = 2`. Opening a journal checks its tables, indexes and constraints before selecting its journal mode. A database with no journal objects and a zero version can be initialized atomically alongside independent application tables. A conflicting table, an incomplete schema or an unsupported version raises `JournalFormatError`. Use a new database path or prepare a separate verified current-format copy. The input file stays available for inspection.

Native opens inspect pending WAL contents in a temporary directory before accessing the file's sidecars. The filesystem needs temporary space for its database and WAL when a WAL is present. Open a partition through its active storage owner.

## Engine profiles

| Profile | Driver | Journal | Notes |
|---|---|---|---|
| Native Node | `node:sqlite` | WAL + `synchronous=FULL` | Storage worker serializes access |
| Browser OPFS | `@sqlite.org/sqlite-wasm` | VFS-specific (not blind WAL) | Worker + `opfs-sahpool` default |
| Component host | WIT import | Host-supplied | No SQLite handles cross the membrane |

## Architecture rules

Parse, don't validate: journal inputs cross one parser boundary (stream ids,
expected revisions, fence tokens) and become derived types — branded positions
and fenced append requests — so `SqliteJournal` internals operate on parsed
values, not raw DTOs.

## Durable event IDs

Journal ULIDs are seeded from the durable event count on open. Allocation also
checks existing IDs inside the append transaction, so resetting a manual clock,
reopening a database, or interleaving independent local handles cannot reuse an
old event ID. The time/counter algorithm stays deterministic for fixture clocks;
this does not relax the single active storage-owner deployment model.
`packages/runtimes/runtime-local/test/eventstore-reopen-ids.test.ts` covers default
clock reopen and independent handles; the generated API execution test covers
workflow resume after reopen. EventEnvelope wire records and their Protobuf/CUE
constraints are unchanged; the storage journal tests exercise the append port.
