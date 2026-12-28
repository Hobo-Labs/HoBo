# `@hobo/fleet-authority`

The HoBo Fleet authority service: the HTTP API, sign-in,
the composition of the recorder and registry projection, operations (key
ceremony, rotation, backup, restore), the status feed and the witness. Its
composition roots are `hobo-fleet-authority` and `hobo-fleet-witness`.

Operating it: [the fleet runbooks](../../../../docs/runbooks/fleet/index.md).

## Entry points

| Entry point | Does |
|---|---|
| `runCeremony` | Generates the NATS operator key offline as two shares |
| `rotateKey` | Add, publish, switch, remove; resumable |
| `backup`, `restore` | Archives the event store and audit stream; restores with an incarnation increment |
| `createStatusFeed` | Emits the availability events of the enrollment API and the NATS callout |
| `OpsContext`, `RotatableKey` | The operations' inputs |

`createPrincipalDirectory({ entries, rules })` lets another host place people in
tenants by the authority's own rules: `entries` names a person, and `rules`
matches a claim from the sign-in provider. A person who matches several of them
gets the tags of all.

A rule compares `equals` with each whole value of the claim. Values are separated
by commas, and in `scope` and `scp` also by spaces, so `acme` does not match the
group `acme contractors`. A provider that sends another claim as one
space-separated string needs a rule for the whole string. The
OpenID Connect sign-in writes a comma inside a listed group name as `%2C`.

## Parts

Each part has its own README next to its code.

- **Operations** — [`src/ops/README.md`](src/ops/README.md).
  `runCeremony`, `rotateKey`, `backup` and `restore` for both profiles. Each
  reads the JSON configuration at `OpsContext.configPath` and composes the
  deployment itself. Rotation is resumable (add, publish, switch, remove);
  the backup is one `hobo-fleet-backup/v1` file; restore raises the authority
  incarnation in a witnessed trust record. The high-availability restore
  answers `unavailable` until the journal gains an envelope-preserving import.
  Trust record sequences are compared with `compareSequences` from
  `@hobo/core/order` when restoring or accepting a rotation.
- **Status feed** — [`src/status/README.md`](src/status/README.md).
  `createStatusFeed`: one `slo.Measured` event per finished minute for the
  enrollment API (target 0.999) and the NATS callout (target 0.9995).
  Its idempotency key is the component and the minute, so a retry adds no event.
- **Authority service** —
  [`src/service/README.md`](src/service/README.md). The HTTP service over
  `EnrollmentAuthority` (41 routes plus `/healthz` and `/readyz`, each with
  its auth mode checked before the method runs), its composition for both
  profiles from one `FleetAuthorityConfig` file, the identity pieces (RS256
  token issuer carrying the incarnation and verifying through `verifyJws`
  from `@hobo/fleet-core/keys` against its key ring, assertion verifier, directory,
  accounts, tag-based fail-closed policy engine, decision recorder), the
  sign-in factories imported by the operator, and the binaries
  `hobo-fleet-authority --config <file>` and `hobo-fleet-witness --config
  <file>` (OpenBao secret store only). The witness connects with the
  witness user's credentials and publishes its co-signatures through that
  connection's audit log, which writes them to `fleet.audit.witness`
  (`publishOverAuditLog`). Fallbacks: none. Form posts become a
  null-prototype JSON record, and the operations JSON helpers read fields as
  own properties only.
- **Acceptance** — [`acceptance/README.md`](acceptance/README.md). The world
  the behaviour steps (`features/`, `pnpm --filter @hobo/fleet-authority run
  test:behavior`) run:
  the real authority behind its HTTP handler with its own trust anchor, on the
  in-memory bus. `acceptance/enroll-and-run.integration.test.ts` enrolls
  devices by token and browser approval against `nats-server` and runs an
  `oci-command` job to `SUCCEEDED` in the real `S1` sandbox; it fails rather
  than skips when either is missing. `pnpm run fleet:soak` brings up the
  high-availability profile of `packages/internal/fleet/authority/deploy` and writes `fleet-soak.json`.
The shipped authority binary imports sign-in factories from `@hobo/fleet-signin` and overlay credential minters from `@hobo/fleet-connectivity`. When embedding the authority, supply your own factories through `ProfileAdapters.signInFactories` and `overlayFactories`. Each configured provider ID must match an imported factory.

## Gates

- **TypeScript:** `pnpm --filter @hobo/fleet-authority run build`.
- **Protobuf + CUE:** `data-models/fleet_authority.proto` holds the service's
  deployment settings and `fleet_authority.cue` constrains them; requests and
  responses are `@hobo/fleet-core` records. Parse, don't validate: every request body
  is parsed into its derived type (the generated record, constrained) before a command sees it.
- **PACT:** the HTTP API's consumer pact is
  `packages/internal/fleet/core/contracts/fleet-authority.pact.json`, written by
  `@hobo/fleet-core/client`'s tests, and read here by that path through
  `repoPath` from `@hobo/repo-root`. This package replays it on
  the provider side in `test/contracts/fleet-authority.pact.provider.test.ts`:
  every interaction, none skipped, against the real service through
  `test/support/harness.ts` `send()`. A fresh service is brought to each
  provider state; the state supplies the caller, the ids the service
  generated for the pact's example ids, and a body where the example cannot
  pass the service's checks (signatures, the required coordination and
  approval modes). The sent request must still match the pact (body by type,
  `DPoP` and `Authorization` by regex, no credential the pact lacks) and the
  answer its status, headers and body by PACT v3 type matching
  (`test/contracts/pact.ts`; `@hobo/testing-contract-harness`'s `verifyPact` compares
  values, not matching rules). The harness uses the memory credential
  issuer (ES256 JWKS, as the pact's example); the deployed `JwtSvidIssuer`
  serves RS256 keys, whose JWKS would not type-match the example's `x`/`y`.
  `test/contracts/status-feed.pact.test.ts` holds the contract with the status
  page: it generates a Pact from what the page's projection reads in each
  `slo.Measured` event, and verifies the real status feed against it.
- **Tests:** `test/`, with `*.integration.test.ts` against `nats-server`.
  `test:integration` fails when it selects no file.

## Architecture placement

A service at layer 3. Each HTTP route is one command of `EnrollmentAuthority`;
commands read their stream on the event store (SQLite through
`src/compose/sqlite-store.ts` in the standalone profile, which reads past the
1,000 events SQLite returns per call; the journal store in the
high-availability profile), decide, and append `fleet.*` events. The recorder
and the registry projection are actors that build materialized views by
replay; snapshots are caches, and the read stores are the `fleet-registry` and
`fleet-views` buckets.

## Shared test fixtures

The acceptance world imports `createFakeSandboxDriver` and the other plumbing fakes from `@hobo/fleet-core/testing`, a declared dependency, so turbo builds it first and impact selection sees the edge.

`opsFixture` removes its temporary folder when the test that made it finishes, so call it inside a test.

The registry-changes test counts the subscription's polling rounds and waits for them, so it does not depend on how long a round takes.
