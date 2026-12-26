# @hobo/fleet-network

Use this package to compose a fleet with your own overlay network and DNS provider. Supply the overlay and DNS provider IDs in configuration, pass an implementation of the corresponding `@hobo/core` port, and list the gateway DNS suffixes you trust in `dns.public.allowedGatewaySuffixes`. The DNS manager refuses to publish an endpoint outside that set.

The `@hobo/fleet-network/json` entrypoint re-exports `@hobo/core/json`.

## Usage metering

`createInMemoryMeteringSink` and `createLogMeteringSink` record usage for tests and
logs. Durable metering, plans and invoices belong to
[`@hobo/economics-billing`](../../economics/billing/README.md).

## Secretless leases

A secretless lease belongs to the tenant and workload it was opened for.
`mediate`, `renewLease` and `closeLease` require the lease ID and the caller as a
`LeaseHolder`. A caller with a different tenant or workload is refused, even
when it knows the lease ID. Renewal never extends a lease past
`maxLeaseLifetimeSeconds` from when it was opened (four lease TTLs unless
set), so a lease cannot be kept alive forever.

The overlay transport tests wait for the handler calls they expect and do not sleep.
