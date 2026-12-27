# @hobo/policy-cedar

SDK releases expose this workspace through `@hobo-labs/engine/policy/cedar`.

The Cedar policy engine behind the broker's gate-plane port, extracted from
`@hobo/economics-broker`. The broker depends on this package and
re-exports `createCedarGatePlane`, so existing imports keep working; the
dependency points provider->contracts only (no cycle).

- **Authorization request**: POST `/v1/is_authorized` on a cedar-agent with
  `principal` / `action` / `resource` entity literals derived from the Policy
  IR request plus a `context` carrying phase + costQuota. `cedarEntityUid`
  from `@hobo/core/source-literals` writes every entity literal: ids and
  actions are escaped Cedar strings, so an id such as `adm\u{69}n` stays that
  literal id and never becomes `admin`, and a quote cannot end the literal.
  A kind becomes a PascalCase entity type (`iac-target-execution` is
  `IacTargetExecution`); a kind that cannot name a Cedar type denies with
  `policy-request-invalid` without calling the engine.
- **Fail-closed**: only an explicit `"Allow"` decision allows; transport
  errors and non-200s DENY with `policy-engine-unavailable` — an unreachable
  policy engine never allows. Cedar skips a policy that fails to evaluate, so
  an `Allow` whose `diagnostics.errors` is not empty may have skipped a
  `forbid`; it DENIES with `policy-evaluation-failed`. Guard optional context
  attributes with `context has <name>`.
- **Governed by default**: every evaluation (allow included) records a
  `policy.Decided` fact with engine id `cedar@v1`; deny reasons cite the
  Cedar policy ids from `diagnostics.reason` when present.
- **Credentials**: an optional `tokenProvider` resolves the engine credential
  out of the token broker; the adapter holds no raw secret and uses only the
  injected fetch. The credential is the whole `Authorization` value, because
  cedar-agent compares that header with its key and refuses a `Bearer` prefix.

Wire form of the verdict is pinned in
[`data-models/provider_cedar.proto`](./data-models/provider_cedar.proto)
(+ CUE bounds); the HTTP boundary is fixtured in
[`contracts/pacts/provider-cedar-boundary.pact.json`](./contracts/pacts/provider-cedar-boundary.pact.json).
[`test/cedar-boundary-pact.test.ts`](./test/cedar-boundary-pact.test.ts) replays
it: the adapter must send the recorded request, and the Cedar engine
(`@cedar-policy/cedar-wasm`) must answer it with the recorded verdict under a
production freeze policy.
[`test/cedar-agent-live.test.ts`](./test/cedar-agent-live.test.ts) replays the
same Pact over HTTP against the pinned cedar-agent image. The
`pinned-images-docker` CI lane runs it when this package changes; other runs
skip it. That agent has no key set, so only the unit test covers the
`Authorization` value.

## Architecture evidence

Untrusted engine responses become parsed derived types at the boundary —
the verdict parse follows parse, don't validate (parsed derived types, never booleans over raw JSON): only an explicit
`"Allow"` decision allows, anything else (including malformed documents)
fails closed to deny, and only string policy ids survive from
`diagnostics.reason`. The adapter emits no events itself beyond returning
`policy.Decided` facts on the gate decision: the command → event pipeline
is the broker's — its actors append the facts this plane returns to the
event store, and the broker's materialized views / projections (with
snapshots feeding read stores) expose decision history; this package only
lowers the engine verdict onto that flow.

The adapter parses the authorization response at its HTTP boundary. Only
Cedar's explicit `Allow` decision grants access. Policy IDs come from string
entries in the diagnostics reason list.

## Testing

The package `typecheck` covers every file under `test/`.
