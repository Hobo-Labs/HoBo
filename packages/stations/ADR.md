# @hobo/stations

Production home of `station()`, StationService, Rails, and the local Station client.

See [ADR Station control-plane occupancy](../../docs/design/adr/01-architecture-core.md#adr-0131)
and package [ARCHITECTURE.md](./ARCHITECTURE.md).


## CI budget-signal bridge

The Station budget subscriber uses `createHostedCiBudgetRoutingBridge()` to
deliver scoped Broker resets, crossings and recoveries through the relay's
revisioned signal API. The relay combines those watermarks with the operator's
desired threshold profiles. Replaying an older transition leaves the newer
observation in force. The subscriber rereads the active budget and revision on
a conflict, and propagates failures for journal retry.
