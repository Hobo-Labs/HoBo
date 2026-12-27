# @hobo/policy-opa

SDK releases expose this workspace through `@hobo-labs/engine/policy/opa`.

The OPA/Rego policy engine behind the broker's gate-plane port, extracted
from `@hobo/economics-broker`. The broker depends on this package
and re-exports `createOpaGatePlane`, so existing imports keep working. This
package must not import the broker, because that would create a dependency
cycle. Its `PolicyEngine*` types therefore mirror the broker's `GatePlane`,
`GateDecision`, `RejectionReason`, `RejectionPlane` and `FetchLike` types by
structure. Change both sides together so that they stay assignable.

- **Decision path**: POST `/v1/data/hobo/broker/decision` on the OPA Data API
  with `{ input: { request, costQuota } }`; the Rego result document
  (`effect`, `reasons[]`, `policyIds[]`) lowers onto the engine-neutral gate
  decision. A reason without a known `plane` gets `policy`, and a reason without
  a `message` gets its `code`.
- **Fail-closed**: transport errors, non-200s, a body that is not JSON, a
  `tokenProvider` that throws, undefined results, and unknown effects DENY with
  `policy-engine-unavailable` / `policy-denied`, so `evaluate` returns a reason
  in each of these cases. The denial does not repeat the `tokenProvider` error
  text, which could hold credential material.
- **Governed by default**: every decision OPA returns (allow included) records a
  `policy.Decided` fact with engine id `opa/rego@v1`. A
  `policy-engine-unavailable` denial records no fact.
- **Credentials**: an optional `tokenProvider` resolves the OPA credential out
  of the token broker; the adapter holds no raw secret and uses only the
  injected fetch.

Wire form of the decision document is pinned in
[`data-models/provider_opa.proto`](./data-models/provider_opa.proto) (+ CUE
bounds); the HTTP boundary is fixtured in
[`contracts/pacts/provider-opa-boundary.pact.json`](./contracts/pacts/provider-opa-boundary.pact.json).
[`test/opa-boundary-pact.test.ts`](./test/opa-boundary-pact.test.ts) replays it:
the adapter must send the recorded request and lower the recorded answer to the
whole gate decision. The answer comes from the Pact.
[`test/opa-server-live.test.ts`](./test/opa-server-live.test.ts) replays the same
Pact against the pinned OPA server image. The `pinned-images-docker` CI lane runs
it when this package changes; other runs skip it.

## Architecture evidence

Untrusted engine responses become parsed derived types at the boundary —
`parseRegoResult` follows parse, don't validate (unknown effects fail closed to deny, malformed reasons are
dropped, only string policy ids survive). The adapter emits no events
itself beyond returning `policy.Decided` facts on the gate decision: the
command → event pipeline is the broker's — its actors append the facts this
plane returns to the event store, and the broker's materialized views /
projections (with snapshots feeding read stores) expose decision history;
this package only lowers the engine verdict onto that flow.

## Testing

The package `typecheck` covers every file under `test/`.
