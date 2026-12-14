# @hobo/economics-routing

This package plans routing over named paths in a directed network. One
request describes a single currency and accounting horizon. A resource
is a network link or a processing step. Use a self-loop to represent work
on one node. Reuse the same resource ID across paths to share capacity and
fixed costs. Domain IDs name correlated failures such as a power supply,
a transit link, or a provider control plane.

Run `pnpm codegen` after editing the CUE and Protobuf network contracts.
Run `pnpm test:schema`, `pnpm build` and `pnpm verify` here. The manual
verification requires Z3. The checker translates the emitted integer
instructions and compares each with its SMT definition on arbitrary
integers. A transition model checks majority intersection, monotonic
fencing epochs, lag and dwell under a successful restore. It assumes
the underlying store enforces fencing and membership.

Call `route(network)` with a parsed Network. The executable Pact under
`contracts/pacts` shows the full wire format. Each demand is indivisible.
Split traffic into multiple demands for finer allocations. Paths list a
complete ordered walk from the source, including necessary dependencies.
Repeated hops consume capacity on each visit. Candidates are supplied by
the caller, so only declared walks compete. All destinations offered to
one demand must provide the same capability.

The first event is normal operation. Events form an explicit joint
distribution in basis points. Add required zero-weight stress events for
failures that must be tolerated regardless of probability. Domain outages
remove all dependent hops and voters. Capacity and latency multipliers
model derating and congestion. Each traversal costs its base delay plus a
linear queue penalty on aggregate load. Supply conservative measured
bounds for jitter, retries and tail delay. A service deadline applies
end to end in every served event. The recovery bound is detection plus
serial recovery time of the path. All timestamps are seconds, delays
milliseconds. Future or expired telemetry returns unknown.

Reserve every used resource once across scenarios, including voting
members. Variable and migration prices are per-event, in integer micros.
The budget is enforced in every event. The solver minimizes expected
micros, worst served latency or outage probability and reports the
nondominated alternatives. Optional events can shed all traffic within
the availability allowance. Resubmit observations to adapt. Set an
incumbent and lock expiry to suppress voluntary baseline movement.
Writer demands require one stable electorate, an available strict quorum,
a newer fencing epoch, fencing evidence and replication lag within RPO.
Use one demand per writer. Only one scenario executes at a time.

An exhausted search returns feasible with a partial frontier if there is
a witness, otherwise unknown. Only exhaustive results claim optimality
or infeasibility. The package plans changes. Adapters must verify live
fences, leases, capacity reservations and health before serving traffic.
