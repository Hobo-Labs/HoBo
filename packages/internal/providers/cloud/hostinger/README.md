# @hobo/cloud-hostinger

The Hostinger `CloudProvider`: the Hostinger row of the cross-cloud equivalence
table, a full allocatable Yard catalog, and bearer-token `ResourceResolver`s
that converge what you already bought, once the
request proves it belongs to the deployment.

```sh
pnpm --filter @hobo/cloud-hostinger test
```

## Read this first: on Hostinger, allocation is a purchase

Every other provider in this repo allocates a resource with an API call.
Hostinger sells *hosting plans*: a VPS, a hosting plan and the MySQL database
that comes with it are all obtained by placing a billing order, and the public
API manages instances you already own.

This package is built around that rather than papering over it:

- `reconcile()` finds the instance you bought, refuses it unless the deployment
  can prove it is its own (see [Ownership](#ownership)), converges its mutable
  state, and reports what it found.
- When there is no instance, it refuses with remediation naming the
  purchase — it does not place the order.
- The refusal is enforced by the **transport**, not just by the code: the guard
  allowlists `/api/vps/v1/` and `/api/dns/v1/` and deliberately not
  `/api/billing/v1/`. A later edit cannot quietly start spending the account's
  money without widening a policy a reviewer sees.
- `delete()` on a VPS refuses too: destroying one means cancelling a paid plan.
  Cancel it in hPanel; a later reconcile will then report the resource absent.

## What this package ships

- **Equivalence → default Resource Definitions** (`EQUIVALENCE_CLASSES` /
  `createHostingerProvider`), with Matching's `satisfies` answering
  full/partial/none rather than fabricating parity.
- **`realize()` → `hobo.iac-program/v1`** for the primary Pulumi lane, with
  bind edges resolving as `${resources.<dep>.outputs.binding}`.
- **A typed authoring surface**: `hostinger.with.vps(…)` and friends, plus slot
  factories (`vps()`, `webHosting()`, `staticSite()`, `mysql()`, `dnsZone()`)
  that each own one `(slot, profile, productId)` triple.
- **A default Yard catalog** (`hostingerYardSpec()`), as canonical rows
  `@hobo/yards` parses.
- **Converging resolvers** (`hostingerResolvers()`) against
  `developers.hostinger.com` over an injected, guarded transport.
- **The published Capability Manifest**, with declared cost facts and a
  credential-locator auth posture that stores no material.

## Honest scope

- **Two equivalence classes, not six.** Hostinger sells no object store, no
  managed cache and no managed queue, so `bucket`, `kv`, `queue`, `topic` and
  `secretRef` carry no rows and the equivalence table has two entries. An app
  that needs an S3 bucket gets a truthful `none` from this provider.
- **No live deploy is proven here.** The resolvers and the fleet are exercised
  against a hand-authored pact of Hostinger's documented API (see Contracts). A real deploy
  additionally needs a real token, real network egress, and an account with
  plans already purchased.
- **All 5 catalogued products have resolvers**
  (`HOSTINGER_RESOLVED_PRODUCT_IDS`): the VPS and the DNS zone on
  `/api/vps/v1/` and `/api/dns/v1/`, and web hosting, static sites and MySQL on
  `/api/hosting/v1/`. An earlier revision excluded the last three on the grounds
  that hPanel was the only way to reach them; that was wrong — `/api/hosting/v1/`
  carries `GET|POST /websites`, `DELETE /websites/{domain}`, and the same shape
  for `accounts/{username}/databases`. `HOSTINGER_UNRESOLVED_PRODUCT_IDS` is now
  empty, and stays exported so that stops being true loudly rather than quietly.
- **Widening the guard to `/api/hosting/v1/` did not make this provider able to
  buy anything.** That namespace fills a plan; it does not order one. A website
  create requires `desired.orderId` — a plan the account already owns — and
  refuses without it, and `/api/billing/v1/` is still not allowlisted.
- **The MySQL user password comes from the host's custody**, through the
  injected `resolveDatabasePassword(logicalId)`. It cannot travel in `desired`:
  core refuses credential-shaped keys in a property bag, because `desired` is
  recorded in the event log. The published `endpoint` output is a locator, not a
  DSN, for the same reason.
- **No Resource Definitions are registered** for the `hostinger.*` product ids,
  so a deploy against this Yard still fails closed at resolution
  (`YARD_BINDING_PRODUCT_UNKNOWN`).
- **Endpoint paths and field names are transcribed** from Hostinger's published
  API reference, not replayed against the running service.
- **Cost facts are `declared-provider`.** The VPS price is a monthly plan price
  divided by 730 so it compares with the hourly providers; the multi-year
  discount Hostinger advertises is a real saving it does not model, so it
  over-states rather than under-states. The MySQL price is a genuine zero — the
  database is included with the plan — and `included: 730` is what carries that
  meaning.

## Ownership

HoBo changes or deletes a resource only when it can prove the resource belongs
to the deployment. Otherwise it stops with `RESOLVER_OWNERSHIP_UNPROVEN` before
any write. Hostinger's API has no tag, label or description on a virtual
machine, a DNS zone, a website or a database, so nothing can be written on the
resource. The proof is one of:

- `ref.physicalId` names the resource, because an earlier reconcile returned
  that id and the caller recorded it, or the operator pinned it.
- The resource's name is exactly the one HoBo generates for this owner,
  `hobo-<resourceOwnerNameMark(owner)>`. A MySQL database never matches, because
  Hostinger puts the account in front of its name.
- The operator imported its name (`ResolveRequest.imports`).

| Product | What the rule means |
|---|---|
| VPS | A machine found by hostname, or named only by `desired.virtualMachineId`, is refused without one of the proofs. With `ref.physicalId` equal to `desired.virtualMachineId`, setup and rename run as before. HoBo never deletes a machine. |
| DNS zone | The zone exists as soon as you own the domain, so HoBo never creates one. The first reconcile needs `ref.physicalId` set to the domain. Without it, HoBo neither replaces nor deletes records. |
| Web hosting, static site, MySQL | HoBo creates the site or database when none is listed, and returns the id to record: the domain of a site, or `<hosting account>/<database>` for a database, for example `u123456/u123456_app`. One that already exists is refused. |

For MySQL, import the full database name shown in Hostinger, such as
`u123456_app`. A short name such as `app` does not prove ownership.
If you previously recorded `u123456/app`, verify the account and database
in Hostinger before updating the recorded id to `u123456/u123456_app`.

`read` refuses an unproven resource when the request has an owner. Without an
owner it only reports what it sees.

Limits:

- If the response to a website or database create is lost before the id is
  recorded, the retry finds the resource and refuses it, unless it is
  a website with the generated name. Record the id or delete the resource
  yourself.
- The id of a site, zone or database contains only names. If you delete one that HoBo
  recorded and make another with the same name, HoBo takes it for the recorded
  one.
- Deleting a website also deletes every database of that site, whoever made it.
- A MySQL database is created under the hosting account and website that the
  operator names in `desired.hostingAccount` and `desired.websiteDomain`. HoBo does
  not prove that either belongs to the deployment. If somebody deletes that site,
  the database and its data are lost.
- `hostingerVpsFleet` starts and restarts machines that an operator names on the
  command line. It serves no deployment, has no owner to check and refuses every
  other call.

## No inline secrets, on a surface that offers one

Hostinger's VPS setup call accepts a root password. This resolver refuses one:
a `ResolveRequest` is recorded in the event log, so a password in it is a
password in the log, permanently. `desired.password`, `rootPassword`,
`privateKey` and `sshPrivateKey` are rejected before a call is made, and setup
is expressed with `desired.publicKeyId` — the id of an SSH key already uploaded
to the account, which is a reference rather than a secret.

## Convergence, and what it costs

Pinned VPS identities use a direct physical-ID read. A renamed purchased VPS cannot
be replaced by another machine with its old hostname; a missing pinned identity is
not permission to adopt or create a replacement. Name-addressed hosting products
require the pinned domain/database identity to match before any provider call. A
database's identity includes its hosting account, so a changed `desired.hostingAccount`
is refused instead of leading to a same-named database in another account.

Read outputs report `ready` and `operationConfirmed` only from explicit running,
enabled or usable provider state. Mutating acknowledgements remain unconfirmed until
observation. VPS removal still refuses billing cancellation and retains the purchased
resource; a routing change or cancellation refusal does not prove its bill ended.
The financial authority must retain that term's liability through settlement.

The VPS API does not expose a trustworthy application artifact digest. This adapter
does not invent one: production execution needs an independent authenticated
application observation bound to the provider-observed machine/address. A running OS
alone does not establish an app deployment.

Catalog positive rates are `pricingStatus: "estimate"`; a database included in an
already-purchased plan is `"unknown"` until the parent plan and entitlement are
authoritatively bound. It is not an independently free hosting product. Lifecycle
regressions and actual `#CostFact` CUE fixtures cover these boundaries. `test/hosting-price-schema.test.ts` vets them with the pinned cue v0.18.0 from
`cueBinary()` in `@hobo/repo-root` and fails when it is missing.

1. **A hostname that matches twice is a refusal, not a coin flip.** Hostinger
   does not enforce hostname uniqueness, and picking one by listing order would
   make the managed resource depend on the order the API answered in.
2. **Setup never re-runs on a provisioned machine.** Re-running it wipes the
   disk, so a recorded machine that already has an OS has its hostname
   converged and everything else reported.
3. **HoBo changes only the DNS record sets you author.** Hostinger's zone `PUT` with
   `overwrite` replaces the sets with the same name and type and keeps the rest,
   and its `DELETE` takes the sets to remove as `filters`. A set you drop from
   `desired.records` therefore stays in the zone until you delete it, and removing
   the zone from a Bindle deletes the authored sets. Each operation affects
   every value with that name and type. Include any SPF or verification values
   you need to keep when you author a shared TXT set. Hostinger marks this
   `PUT` as deprecated in favour of
   calls for one record; HoBo keeps it because it replaces a whole set at once.
4. **A database name carries its account.** Hostinger prefixes a new database with
   `<account>_`, so HoBo sends, looks up, records and deletes `app` as
   `u123456_app`.
5. **`"replace"` is never emitted** and nothing here polls; asynchronous state
   lands in `diagnostics` as *accepted, not confirmed*.

## Parse, don't validate

Every untrusted value crosses a parse boundary that returns a derived parsed
type or a typed refusal: `parsePublishedManifest` for the published well-known
documents, `expectRecord`/`expectList` for an API response body (Hostinger
answers some collections bare and some wrapped in `{data}`, and both are parsed
rather than coerced), `resolveToken` for a `credentialRef`, and `slotBinding()`
in `@hobo/core` for every catalog row. Fields of a parsed API record are read
as own properties only, so an inherited member such as `constructor` never
reads as a field.

## Event architecture

The provider holds no state. Its manifest snapshot enters the event store as a
registry fact; Matching folds the registry materialized view and records
`match.Decided`; the single-writer ResourceActor dispatches realization; and
`normalizeHostingerYardSignal` folds native VPS and DNS signals into `yard.*`
events. Read stores rebuild from the log, so no snapshot here is load-bearing.

## API surface reached

| Product | Endpoint |
|---|---|
| `hostinger.vps/v1` | `GET /api/vps/v1/virtual-machines`, `GET/POST …/{id}/setup`, `PUT …/{id}/hostname` |
| `hostinger.dns-zone/v1` | `GET/PUT/DELETE /api/dns/v1/zones/{domain}` |

`/api/billing/v1/` is **not** reachable from this package, by policy.

## Contracts

- `contracts/provider-hostinger-api.pact.json` — hand-authored from Hostinger's
  published OpenAPI document (read 2026-12-27): virtual machine list, read,
  setup, hostname, start and restart; the DNS zone read, replace and record
  delete; the website list and create; and the database list, create and
  delete. Each interaction names the provider state it belongs to, and
  `test/support/pact-hostinger-api.ts` replays the interactions of the states a
  test names through `pactBackedTransport`. No provider has verified this pact.
- The OpenAPI document lists `DELETE /api/hosting/v1/websites/{domain}`, but the
  pact does not record it yet; only the stateful fake in
  `test/support/fake-hostinger.ts` answers it. `POST /api/dns/v1/zones/{domain}/reset` exists
  too, and HoBo never sends it because it resets records HoBo did not write.
- The tests keep inline doubles only for responses the document does not
  describe: a 404 for an unknown machine id or an unheld domain's zone read, a
  paginated virtual-machine envelope, a record for a different machine, an
  undocumented machine state, a sparse website record, and provider error text
  that echoes a token. In `test/hosting-lifecycle.test.ts` the virtual-machine
  request still has to match the pact first; only then does the undocumented
  answer replace the recorded one.
- `contracts/provider-hostinger-boundary.pact.json` — HoBo's own boundary for
  this package (manifest, realize, resolve, fleet power).

## Tests

`pnpm --filter @hobo/cloud-hostinger test` runs against the built `dist/`. Under turbo the `build`
dependency already produced it; a standalone run builds it once through `scripts/dev/ensure-built.mts`.
The `pretest` hook does not rebuild `dist/` itself, so a CI shard running several workspace tests at
once never reads half-written declarations.

`test/resource-ownership.test.ts` runs the shared ownership suite over every
product against a stateful fake account. It proves the refusals on that fake,
not on Hostinger.

`test/resolvers.test.ts` and `test/vps-fleet.test.ts` also check that a listing
which cannot show whether a resource exists (a partial page, a broken record, two
of one name) or an answer without an action id is refused, with no write after it.

The declaration, default-Yard, shared redaction and Yard event fold tests run the
shared suites from `@hobo/testing-conformance/cloud`, a workspace development
dependency, so turbo builds that package before these tests and impact
selection sees the edge.

## Ordering

Resolver lists and keys sort with `compareCodeUnits` from `@hobo/core/order`, so their order is the same on every host and locale.
