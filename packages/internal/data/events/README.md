# @hobo/data-events

The reactive-streams + saga kernel for the HoBo data plane (S1-15b): a **Reactor** that folds materializations and
pushes recomputed snapshots over the `Streamer` port with reads-your-writes via
`seq`, and `defineSaga` for cross-aggregate choreography with compensation.
`emit` / `subscribe` over the event log live in `@hobo/core`.
The CLI bundle imports them from `@hobo/core`, so it does not include this package.

Builds on [`@hobo/data-cqrs`](../cqrs) (aggregates/commands) and
[`@hobo/core`](../../core/kernel) (EventEnvelope, EventStore, Streamer ports).

```ts
import { createReactor, defineMaterialization, defineSaga } from "@hobo/data-events";

const openOrders = defineMaterialization({
  name: "openOrders",
  readSet: ["order.Placed"],
  initialState: [] as { orderId: string }[],
  fold: (state, e) =>
    e.type === "order.Placed" ? [...state, { orderId: e.data.orderId }] : state,
});

const reactor = createReactor({ store, streamer });
const sub = await reactor.subscribe(openOrders, { subscriptionId: "sub:orders" });
const { seq } = await orders.execute(deps, "order:1", cmd, ctx);
await sub.awaitSeq(seq); // reads-your-writes: the just-placed order is now visible
```

A subscription holds one materialized view, a value and the `seq` it reflects.
Events outside the materialization's `readSet` leave it unchanged. `current()`
returns a copy.

The schemas in `data-models/` are a language-neutral reference. No code is
generated from them, and the package does not load them at runtime.

## Pinned event bodies

`MIGRATION_EVENT_CONTRACTS` (`src/upcaster-corpus.ts`) pins the wire bodies of
the `migration.*` family. Each type has one current schema backed by the field
declarations in `@hobo/data-core`. The baseline in
`corpus/golden-replay-baseline.json` pins the encoded wire bodies.
`runCanDeployUpcasterGate` checks the supplied fixture contracts against their
declared schemas in the event and CD test suites; those suites pass it a
baseline built from the parsed file's `schema` and filtered `entries` rather
than a spread copy. The CLI can-deploy path does not run this fixture gate.

The gate checks five properties that keep stored event bodies readable:

- Coverage: every version has a pinned body, so a version bump cannot ship
  without a body that proves it can be read.
- Append-only: a baseline entry never disappears or changes digest. Editing a
  pinned body replaces a real historical shape with one that happens to parse.
- Totality: every version below the current one has an upcaster to the next
  version. Events at a version without one are unreadable.
- Purity: an upcaster gives the same output for the same input. One that reads
  a clock or a counter makes replay non-deterministic.
- Golden replay: every pinned body lifts to the current version.

The protobuf codec in `src/upcaster.ts` is hand-written. A varint error can
decode to a different number without throwing, so its tests compare values
across the varint boundaries.

The gate refuses a contract that lists two different schemas for one
version or two different upcasters from one version, and a corpus that pins
one key twice with different bodies, instead of keeping whichever came last.
The same schema or upcaster listed twice is accepted. `decodeEventBody`
refuses a schema that declares one field tag twice.

`test/migration-fact-contracts.test.ts` runs every `@hobo/data-core` executor
against the reference engine, journals the facts on the real event store, and
validates each one against the current version of its contract — so an
emitter and its pinned body cannot drift apart.
`migration.Exported` and `migration.Imported` belong to the tenant export path,
not to an executor, so that test does not expect them.

## Testing

The package `typecheck` covers the TypeScript files under `test/` and `contracts/`.
