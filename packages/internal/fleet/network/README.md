# @hobo/fleet-network

Use this package to compose a fleet with your own overlay network and DNS provider. Supply the overlay and DNS provider IDs in configuration, pass an implementation of the corresponding `@hobo/core` port, and list the gateway DNS suffixes you trust in `dns.public.allowedGatewaySuffixes`. The DNS manager refuses to publish an endpoint outside that set.

The `@hobo/fleet-network/json` entrypoint re-exports `@hobo/core/json`.

## Usage metering

`createInMemoryMeteringSink` and `createLogMeteringSink` record usage for tests and
logs. Durable metering, plans and invoices belong to
[`@hobo/economics-billing`](../../economics/billing/README.md).

## Secretless leases

A secretless lease lets a workload use a service without holding its password.
`openLease` starts a listener on `localHost` (127.0.0.1 unless set) and returns
its address as `localEndpoint`. The connector dials the target, authenticates
and relays the bytes. `namedHost` only changes the host shown in
`localEndpoint`; the caller must make that name resolve to `localHost`.

| Protocol | Target | Credential |
| --- | --- | --- |
| `postgres` | `postgres://user@host:port/database` | Required. SCRAM-SHA-256 and MD5 work. A cleartext password is sent only over TLS. |
| `tcp` | `tcp://host:port` | Refused, because plain TCP has no way to present one. |

A PostgreSQL client connects to the listener without TLS or a password. The
lease fixes the user and database, whatever the client asks for. The
connection to the target uses TLS with a verified certificate
(`sslmode=verify-full`). Without a `sslmode`, a loopback target is reached
without TLS unless `sslrootcert` names a CA file. `sslmode=disable` turns TLS
off for any target.

MySQL and Redis are not offered. A lease for them, or for any protocol without
a plugin, is refused with the list of protocols that are. To add one, register
a `ProtocolPlugin`. The connector supplies `dial`, measures the bytes and
refuses a session from a plugin that never reached the target, or that needs a
credential and never heard back.

`mediate` opens a new connection to the target, authenticates and closes it.
It reports `ok: true` with the measured `handshakeBytes` and the
`bytesProxied` for the lease so far, or `ok: false` with a `reason` and a
`detail`. `onSessionFailure` receives the same reason when a client's own
connection fails, and a PostgreSQL client gets the reason as a server error.
`handshakeTimeoutMs` (10 seconds unless set) bounds the wait for the client's
request and then the wait for the target.

A lease belongs to the tenant and workload it was opened for. `mediate`,
`renewLease` and `closeLease` require the lease ID and the caller as a
`LeaseHolder`, and refuse any other caller. The listener itself cannot tell
callers apart: any process that can reach `localHost` can use it, so run the
connector where only the workload can. Closing or expiring a lease stops its
listener and drops its open connections. Renewal never extends a lease past
`maxLeaseLifetimeSeconds` from when it was opened (four lease TTLs unless
set). `close` ends every lease.

The expiry test advances the lease timer before dialing the real TCP listener.
It checks for connection refusal before listing leases because listing them can
itself close an expired listener.

The `test` script runs each test file in its own process. The PostgreSQL suite
starts child processes, and a child holds its parent's open listeners for a
moment, so in a shared process a listener that another file had just closed
could still accept a connection.

The PostgreSQL suite runs in the `data-live` CI lane, and locally when
`HOBO_TEST_POSTGRES_URL` names a superuser on a disposable server. It adds a password rule for its own role to that server's
`pg_hba.conf` and restores the file afterwards.

The overlay transport tests wait for the handler calls they expect and do not sleep.

## Testing

The package `typecheck` covers every file under `test/`.
