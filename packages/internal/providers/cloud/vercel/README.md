# @hobo/cloud-vercel

Vercel CloudProvider for HoBo Examples OOB yards.

- Equivalence → default Resource Definitions (`EQUIVALENCE_CLASSES` / `createVercelProvider`):
  compute, objectStore, database, kv, **queue** (Vercel Queues, `vercel:queue`: at-least-once
  delivery to a consumer function of the deployment, with delays) and **schedule** (Vercel Cron Jobs, `vercel:cron-job`:
  a cron expression in the project's `vercel.json` that calls one of the deployment's
  own paths with the project's `CRON_SECRET`; realized with that deployment)
- Matching `satisfies` full|partial|none + typed impedance (`vercelImpedanceFindings`)
- **Temporary / agent stations via [Vercel Drop](https://vercel.com/docs/drop)** —
  `provisionTemporaryEnvironmentStation()` creates a **new** project from uploaded
  files (Drop semantics) through an injected transport. HoBo ships no transport
  of its own, so the default call refuses. Browser Drop: https://vercel.com/drop
- **Sponsor-backed claim strategy `vercel.sponsored-project-transfer/v1`** — HoBo
  owns and pays for the project until a human accepts a project transfer request.
  See below.
- **Direct-HTTPS deployment path (the default)** — typed slot factories
  (`project()`, `gitFunction()`, `queue()`, `schedule()`, `cron()`, `sandboxHost()`, `blob()`), REST resource
  resolvers (`vercelResolvers` / `vercelResolverRegistry`), and the default Yard
  catalog (`vercelYardSpec`). No IaC engine, no CLI. See
  [Direct-HTTPS deployment path](#direct-https-deployment-path).

```sh
pnpm --filter @hobo/cloud-vercel test
```

### Local Vercel API emulation

`test/emulator.test.ts` runs the project resolver against
`contracts/provider-vercel-emulator-projects.pact.json`, replayed in-process
through `pactBackedTransport` from `@hobo/testing-core`. A `PactLifecycle`
sequences the recorded project reads: the seeded project, the project after its
build command was updated, the project after deletion, and a created project.
The tests check authorized adoption, update, read, deletion, and isolation
between teams, refusal when authorization is absent, and that a Git-linked
creation whose readback names a different repository is refused without a
second project on retry. Every world must end with no unmatched request and no
fidelity violation; two negative controls show that an unrecorded credential
and an unrecorded update body are reported. The replay runs after the normal
production-host guard, so this lane makes no network calls or Vercel account
changes. The scripted tests still cover lost responses, malformed payloads and
other failures. It does not prove behavior against Vercel.

```sh
pnpm --filter @hobo/cloud-vercel exec vitest run test/emulator.test.ts
```

## `vercel.sponsored-project-transfer/v1`

### This is not an anonymous deployment

The distinction is the whole point of the definition, so it is stated in data
(`SPONSORED_PROJECT_TRANSFER_BOOTSTRAP`) and asserted by test:

| Fact | Value |
| --- | --- |
| `bootstrapClass` | `sponsor` |
| `publiclyAnonymous` | `false` — there is an account and a payer before the claim |
| `initialOwner` | `hobo-sponsor` |
| `costBearerBeforeClaim` | `hobo-sponsor` (`costBearerAfterClaim`: `claiming-team`) |
| `sponsorExposureMinorUnits` | `500` — HoBo's own exposure cap, ranking input only |
| Isolation | dedicated sponsor team + project; credential scoped to `single-project-deploy-and-transfer`; never shared across tenants |

Creating a sponsored deployment spends HoBo's money, so
`createSponsoredDeployment` checks the budget before the first provider call:

- It asks the host's `SponsorLedger` to run the `@hobo/claims` admission check
  and store the hold in one atomic step, so two requests cannot both take the
  last of a budget. The usage it passes leaves out this idempotency key's own
  hold, so a retry is neither refused nor counted twice.
- Over the money or resource cap it throws `SPONSOR_BUDGET_EXCEEDED`. Any other
  limit throws `SPONSOR_ADMISSION_REFUSED`, as do a blank id, a zero cost
  estimate and an unusable policy value, which the message names.
  `DEFAULT_ANONYMOUS_POLICY` does not allow the `sponsor` bootstrap class, so an
  operator has to turn sponsoring on.
- The hold names the session and risk bucket, so the ledger can count those
  limits too.
- A ledger that fails, never runs the check, or returns a missing or unusable
  number throws `SPONSOR_BUDGET_UNAVAILABLE`.
- The hold stays after a failed create, because a create that timed out may
  still have made a project HoBo pays for. The host settles it.

A host implements `SponsoredDeploymentPort` with the real Vercel calls. Its
create takes a `SponsorAdmission`, which only `createSponsoredDeployment` can
make. It must return the existing project when an idempotency key repeats, so a
retry after a timeout never makes a second one that HoBo pays for.

No host ships that port or a ledger yet, so HoBo creates no sponsored
deployments today.

Vercel **Drop** is kept separate (`VERCEL_DROP_CLASSIFICATION`,
`drop-classification.ts`). Vercel documents
[deploying without logging in](https://vercel.com/docs/deployments/deploy-without-logging-in):
logged-out Drop for static sites, and `vercel deploy --temporary` for projects
the CLI builds locally (not in CI). Both give a temporary production deployment
that expires unless a person claims it into a Vercel account. That is why Drop is
`anonymous-claimable` with `accountRequiredToRetain: true`.
`directAnonymousDeployment` is `false` because HoBo has no transport for either
path, not because Vercel lacks one.

### Provider / product / capability / bootstrap / claim / binding

| Provider | Product | Capability profiles | Bootstrap | Claim | Binding |
| --- | --- | --- | --- | --- | --- |
| `vercel` | `vercel.sponsored-project-transfer/v1` (application) | `web.static/v1`, `web.hosted/v1`, `api.http/v1` | sponsor-backed; HoBo-owned project in an isolated sponsor team | project transfer request; **1** human action; code valid **24 h**; atomicity `provider-bundled` | `binding.http/v1` |
| `prisma` | `prisma.postgres/v1` (associated marketplace resource) | `data.postgres/v1` | Prisma-owned resource in its own Yard, connected to the Vercel Yard by a Junction | Vercel coordinates one ceremony; the Prisma resource is its **own** `ClaimItem` | `binding.postgresql/v1`, rotated after claim |
| `vercel` | `vercel.drop-temporary-station/v1` | temporary Environment Station | `anonymous-claimable` | account required to retain; HoBo ships no anonymous transport | n/a |
| `vercel` | `netlify`-style authenticated path | n/a | see `@hobo/cloud-netlify` | n/a | n/a |

### Two ownership facts, one provider ceremony

Vercel presents claiming a project and its connected database as a single
accept. HoBo models them as **two provider-owned `ClaimItem`s**
(`SPONSORED_CLAIM_ITEM_IDS`: `project`, `associatedResource`) with a dependency
edge from project to resource. The database stays in the Prisma Yard; the
shared ceremony does not change provider boundaries. Since a partial transfer
is possible, the bundle uses `claimAtomicity: "best-effort-saga"`.

This is what makes the failure mode representable: when the project transfers
and the Prisma resource does not, the shared `@hobo/claims` reducer refuses
`CompleteClaimBundle`, the bundle lands in repair with the resource item
outstanding, and `runSponsoredProjectTransferClaim` reports
`atomicSuccess: false`. There is no code path that reports atomic success on a
partial transfer. A claim that arrives after an item expired is reported the
same way, with that item outstanding.

`createSponsoredProjectTransferLease` requires `costCapRef`, the approved
spending cap that pays for the project until someone claims it.

`RESOURCE_TRANSFER_CAPABLE_MARKETPLACE_PROVIDERS` records all three providers
the docs name (`neon`, `prisma`, `supabase`); only `prisma` is wired end to end
(`MODELLED_ASSOCIATED_RESOURCE`), because a transfer path is not real until its
verification and rotation steps exist.

### When nobody claims it

Vercel does not document that it removes an unclaimed project, so the sponsor
keeps paying for it. `removeSponsoredProject` deletes it by project id.

Pass the latest expiry of all transfer codes issued for the project. It refuses
until an hour after that (`SPONSORED_PROJECT_REMOVAL_DELAY_MS`), because a
transfer accepted at the last moment continues after Vercel's 202 answer. It
then deletes only a project that the sponsor team owns and that is not being
transferred. Vercel does not document how soon the sponsor's view shows an
accepted transfer, so check that before you run this for customers.

| Answer | Meaning |
| --- | --- |
| `removed` | Vercel accepted the deletion and no longer returns the project. |
| `claimed` | Another account owns it. Nothing was deleted. |
| `not-visible` | This token cannot see it. It was deleted, a claim moved it, or the token has no access. Check in Vercel before you treat it as gone. |

An error with `retryable: true` means try again later. If it says that Vercel
accepted the deletion, a later `not-visible` completes it. Any other error needs a
person. The sponsoring token must
also be allowed to read and delete the project. An associated database has its
own provider and is not removed here. Contract tests cover these calls. They have
not run against Vercel.

Nothing calls it yet. Its intended caller is the trial cleanup in
`hobo serve control`. That needs the project id, the latest transfer code expiry
and the sponsoring credential, which only a host that creates sponsored
deployments can record.

### After the claim

Both ownership facts are verified **independently** — a provider "yes" is not
verification:

- **Project** — `verifyProjectOwnership` answers `verified` only when
  `GET /v9/projects/{idOrName}` names the expected `accountId` and shows no
  running transfer. A running transfer to that account is `pending`, and so is
  an accepted one that the sponsor cannot see finish, even when it can no longer
  read the project at all. Everything else is `not-verified`.
  `verifyTransferAcceptanceCallback` checks the HMAC-SHA256 webhook signature
  when a callback is configured; it proves acceptance, not completion.
- **Associated resource** — `verifyAssociatedResourceOwnership` goes through an
  injected `AssociatedResourceOwnershipProbe`. Vercel exposes no
  claims-generator-side endpoint for this, so the port is the honest shape;
  the unverified case is `CLAIM_NOT_VERIFIED`, never an assumption.
- **Sponsor authority removed** — `revokeSponsorAuthority` deletes every token
  id known *before* the claim via `DELETE /v3/user/tokens/{tokenId}`.
  `revokeSponsoringToken` returns a `RevocationOutcome` from
  `@hobo/core/revocation`: `revoked` only when Vercel answers 200 naming that
  token id. A 404 is `unknown`, because Vercel answers the same for a token
  another credential owns, and `revokeSponsorAuthority` then fails with
  `CLAIM_NOT_VERIFIED` instead of reporting the sponsor's authority removed.
- **Bindings rotated** — `rotateAssociatedResourceBinding` emits a new
  `SecretRef` and refuses plaintext credential material
  (`BINDING_ROTATION_REQUIRED` when rotation has not happened).

The claim URL is a bearer token. `buildClaimAction` returns it as a
`SecretValue` and `storeClaimAction` deposits it in a `@hobo/claims` owned
one-time action store, bound to the `owner` principal that stored it, so only
that owner's current principal can redeem it; callers get a redacted handle.
The package names `OwnerPrincipal` from `@hobo/claims` and has no runtime
edge to `@hobo/identity-core`.

### Verified provider facts

All URLs below were fetched and read on the dates shown
(`VERCEL_EVIDENCE_CHECKED_AT`, `SPONSORED_PROJECT_TRANSFER_SOURCES`). These are
ranking input, never billing input, and no vendor signed anything.

| Fact | Source | Checked |
| --- | --- | --- |
| Claim URL is `https://vercel.com/claim-deployment` with the transfer code in a `code` query parameter; associated resources transfer with the project; accept is `PUT /projects/transfer-request/:code` | https://vercel.com/docs/deployments/claim-deployments | 2026-12-26 |
| `POST /projects/{idOrName}/transfer-request` returns a code **valid 24 hours**; optional `callbackUrl` + `callbackSecret` webhook signed HMAC-SHA256; `410` on an expired code | https://vercel.com/docs/rest-api/reference/endpoints/projects/create-project-transfer-request | 2026-12-26 |
| Resource transfer accept calls the integration server twice (verify, then accept); documented failure modes include invalid provider claim id, missing installation, billing plan conflict, resource ownership | https://vercel.com/docs/integrations/create-integration/marketplace-flows | 2026-12-26 |
| `GET /v9/projects/{idOrName}` returns a required `accountId` — the post-transfer ownership fact | https://vercel.com/docs/rest-api/reference/endpoints/projects/find-a-project-by-id-or-name | 2026-12-26 |
| `DELETE /v3/user/tokens/{tokenId}` invalidates a token; `current` invalidates the authenticating token | https://vercel.com/docs/rest-api/reference/endpoints/authentication/delete-an-authentication-token | 2026-12-26 |
| Function request body cap 4.5 MB by default; response body cap 4.5 MB unless streamed; Hobby max duration 300 s; streaming supported | https://vercel.com/docs/functions/limitations | 2026-12-26 |

**Unverified / deliberately absent.** Numeric capability keys appear on the
candidate only where a doc states them, so a `required` ask for an unread limit
fails closed instead of selecting on a guess. Not verified here: any per-file or
file-count deploy limit; Neon and Supabase transfer paths (recorded, not wired);
whether the claims generator can read associated-resource ownership after
transfer (hence the injected probe).

**Offered by Vercel, not by this definition.** Two capabilities stay at the lower
value because the sponsored deployment does not set them up:

- `websocketUpgrade: false`. Vercel Functions
  [serve WebSockets](https://vercel.com/docs/functions/websockets) with Fluid
  compute. HoBo neither configures nor tests that here.
- `maxBodyBytes: 4500000`. The 4.5 MB default is read as decimal megabytes, the
  smaller reading. A 20 MiB request limit is in public beta and needs Fluid
  compute, 4 GB function memory and a project environment variable, none of which
  HoBo sets.

### Errors, transport, idempotency

Typed `VercelProviderError` with stable codes: `PROVIDER_RATE_LIMITED`,
`PROVIDER_AUTH_FAILED`, `PROVIDER_CONTRACT_CHANGED`,
`PROVIDER_OPERATION_AMBIGUOUS`, `CLAIM_EXPIRED`, `CLAIM_NOT_VERIFIED`,
`CLAIM_PARTIALLY_COMPLETED`, `BINDING_ROTATION_REQUIRED`,
`SPONSOR_ADMISSION_REFUSED`, `SPONSOR_BUDGET_EXCEEDED`,
`SPONSOR_BUDGET_UNAVAILABLE`, `SECRET_CUSTODY_UNAVAILABLE`. `redactProviderText`
strips credential shapes from anything that reaches a log or an error detail.
It is the shared redactor (`@hobo/redaction`) plus Vercel's claim
and transfer codes, and the shared one's tests hold the hostile-text cases.
It searches the first `REDACTION_WINDOW` (8192) characters of a text, or four
times its `maxLength` when that is more, and, when that cut falls inside a run of
non-whitespace, the rest of that run, and marks a longer text cut; every shape is
linear in the text. So a hostile body of a megabyte with whitespace in it costs
no more than the window, a long body with none, such as compact JSON, is searched
whole and still shows its start, redacted, and no credential the cut runs
through leaves anything behind. A private key with a BEGIN line and no END line
is redacted to the end of what is searched, and a key is redacted from its BEGIN
line to its own END line, past any other END line (a certificate's) inside it.

`createGuardedTransport` allows HTTPS only, to `api.vercel.com` only
(`VERCEL_API_ALLOWED_HOSTS`), on allowlisted path prefixes, with no redirects
and bounded response size and timeout.

An ambiguous timeout is resolved by observation, not retry:
`observeOrAdoptProject` adopts the existing project when it is already there and
reports the transferring, already-transferred and unreachable cases distinctly, so a repeated
bootstrap cannot double-create.

Tests are offline. Fixtures under `test/fixtures/` carry obviously fake
credentials (`FAKE-…`).

## Direct-HTTPS deployment path

HoBo's default way to put a resource on Vercel is to call Vercel's documented
REST API over an injected, guarded transport. There is no infrastructure-as-code
engine holding a state file, no plan/apply round trip, and no shelling out to
`vercel`. Three modules make that path:

| Module | Exports | What it is |
| --- | --- | --- |
| `src/slots.ts` | `staticDeployment`, `project`, `gitFunction`, `queue`, `schedule`, `cron`, `sandboxHost`, `blob`, `edgeConfig`, `vercelSlots` | Typed factories that emit `SlotBinding` records through core's parse boundary |
| `src/resolvers.ts` | `vercelResolvers`, `vercelResolverRegistry`, `VERCEL_RESOLVER_TRANSPORT_POLICY`, `VERCEL_UNRESOLVED_PRODUCT_IDS` | `ResourceResolver` implementations that converge a resource against the REST API |
| `src/default-yard.ts` | `vercelYardSpec`, `vercelSlotCatalog`, `vercelYardRows`, `VERCEL_DEFAULT_BINDINGS` | The default Yard catalog as raw, canonically-sorted rows |

### Slot factories

Each factory has its own options type — never `Record<string, unknown>` in the
signature — and returns `slotBinding({…})` from `@hobo/core`, so credential
screening, JSON-safety, key sorting, and freezing all happen at core's parse
boundary rather than here.

| Factory | Slot | Profile | Product id |
| --- | --- | --- | --- |
| `staticDeployment(options?)` | `web` | `web.hosted/v1` | `vercel.static-deploy/v1` |
| `project(options?)` | `web` | `web.project/v1` | `vercel.project/v1` |
| `edgeFunction(options?)` | `service` | `service.worker/v1` | `vercel.edge-function/v1` |
| `gitFunction(options?)` | `api` | `api.http/v1` | `vercel.function/v1` |
| `queue(options?)` | `queue` | `queue.at-least-once/v1` | `vercel.queues/v1` |
| `schedule(options?)` | `service` | `service.scheduled/v1` | `vercel.schedules/v1` |
| `cron(options?)` | `service` | `service.scheduled/v1` | `vercel.cron/v1` |
| `sandboxHost(options?)` | `service` | `service.batch/v1` | `vercel.sandbox-host/v1` |
| `blob(options?)` | `bucket` | `bucket.object/v1` | `vercel.blob/v1` |
| `edgeConfig(options?)` | `kv` | `kv.key-value/v1` | `vercel.edge-config/v1` |

The whole option bag is forwarded minus `undefined` values, so an undeclared key
is **screened** by core rather than silently dropped — a swallowed `apiKey` is
worse than a refusal. No defaults are invented for provider settings: absent
means absent, and the Resource Definition decides what an unset `framework` or
`access` means.

### The default Yard

Import `Yard` from `@hobo/yard-vercel` to add a Vercel deployment target to a Station. It carries Alchemy mappings for a service or API deployment, a project, and a domain alias. Supply `runtime: { client, resolveCredential }` when constructing the Yard or provide the `VercelYardRuntime` Effect service to its provider layer. The service mapper receives the project, artifact digest and credential locator in `VercelServiceDeploymentProps`. The provider resolves credentials at deployment time.

`Catalog()` from the same entry point returns the inventory of offered slots. `vercelYardSpec()` returns its regions and rows sorted by profile, product and connectivity. A slot can advertise several offerings for later selection.

`regions` defaults to Vercel's documented default function region (`iad1`). An
empty or malformed region list is refused (`VERCEL_YARD_REGIONS_EMPTY`,
`VERCEL_YARD_REGION_INVALID`) rather than silently replaced with the default.

### Resolvers

`reconcile` is convergent and idempotent: it looks the resource up first — by
`ref.physicalId` when the caller has one, otherwise by the deterministic name
derived from the request — and only then creates. A resource found by name is
never taken over: it is changed or deleted only when it is proven to belong to
the requesting deployment. The second run with the recorded ID reports `noop`
when nothing differs. `adopt` reports a proven resource whose ID the request had
not recorded. `delete` reads first and treats an absent resource as success.
`replace` is never emitted: nothing here deletes and re-creates a resource
behind the caller's back.

### Which resources HoBo may change

A request names its deployment in `request.owner` and passes the ID it recorded
at creation in `ref.physicalId`. Without proof, `reconcile` and `delete` answer
`RESOLVER_OWNERSHIP_UNPROVEN` and send no change. `read` answers the same when
the request has an owner; without an owner it only observes.

| Product | Proof |
| --- | --- |
| `vercel.edge-config/v1`, `vercel.blob/v1` | The recorded ID, or the slug or store name `hobo-<owner's name mark>`. Vercel documents no tag field for either. |
| `vercel.project/v1` | The host's `verifyProjectControl` or `verifyProjectDeletion` approval of the exact project ID. A project whose `HOBO_OWNER` variable holds the owner's mark is recognised as HoBo's own, so it needs no `adopt` approval. Another owner's mark is refused. |
| `vercel.static-deploy/v1`, `vercel.function/v1` | `meta.hoboOwner`, written in the create request when it has an owner. A deployment without that entry needs its recorded ID. Deletion always needs the recorded ID. |
| The project that `vercel.function/v1` or `vercel.static-deploy/v1` deploys to | The `HOBO_OWNER` variable, or the project's id or `<teamId>/<project name>` in `request.imports`. An approved `projectId` selects the project but does not prove it. Without an owner in the request, the approved `projectId` is the proof. |
| `vercel.schedules/v1` | The `meta.hoboOwner` of its deployment, the recorded ID, or `<deploymentId>/schedules/<name>` in `request.imports`. An approved `deploymentId` selects the deployment but does not prove it. Without an owner in the request, the approved `deploymentId` is the proof for enabling it. |
| `createVercelTrafficRouting` project routes | A route ID and description that both carry a digest of the tenant and the plan. |
| `createVercelTrafficRouting` rolling-release configuration | Written by this adapter instance. Vercel documents no field for a mark. |
| `vercel.queues/v1`, `vercel.cron/v1`, `vercel.sandbox-host/v1` | These never change a Vercel resource. |

Limits:

- `HOBO_OWNER` is a plain, nonsecret environment variable for the
  `development` target. HoBo sends it in the project create request when the
  request has an owner, and reads it with `GET /v10/projects/{idOrName}/env`. The
  token needs permission to read project environment variables. A project that
  loses the variable is refused until it is set again or imported.
- If the answer to a create is lost before the ID is recorded, a retry is
  refused for an Edge Config or Blob store, unless its slug or name is the
  owner's name mark. Check the resource in Vercel, then record its ID or remove
  it. Projects and deployments created with an owner are found again.
- When a Blob store was created but its project connection failed, `reconcile`
  returns `create` with the store ID, `ready: false`, `operationConfirmed: false`
  and a diagnostic. Reconcile again with that recorded ID and a new
  `operationId` to connect it.
- Connecting a Blob store adds `BLOB_STORE_ID` to the approved project. The
  caller vouches for that project; HoBo does not check its `HOBO_OWNER`
  variable.
- `createVercelTrafficRouting` merges its routes into the project's own and
  removes only its own on revoke. It refuses to apply when a route ID it needs
  belongs to someone else, or when a staged route version holds changes HoBo did
  not make, because promoting it would publish them. It refuses a
  rolling-release configuration it did not write. An identical one is used and
  stays after revoke. The adapter keeps applied plans in memory, so after a
  restart `revoke` answers that the plan was not found and deletes nothing.
  Vercel offers no conditional write: a change made between HoBo's read and its
  write is not detected.

**Endpoints covered.**

| Product id | Endpoints |
| --- | --- |
| `vercel.blob/v1` | `GET /v1/storage/stores`, `POST /v1/storage/stores/blob`, `GET /v1/storage/stores/{id}`, project connection `POST`/`PATCH`/`DELETE`, `DELETE /v1/storage/stores/blob/{id}` |
| `vercel.project/v1` | `POST /v11/projects`, `GET /v10/projects/{idOrName}/env`, `GET /v9/projects/{idOrName}`, `POST /v9/projects/{idOrName}/link`, `PATCH /v9/projects/{idOrName}`, `DELETE /v9/projects/{idOrName}` |
| `vercel.function/v1` | `POST /v11/projects`, `GET /v10/projects/{idOrName}/env`, staged Git deployment with `POST /v13/deployments` and scoped deployment/project readback |
| `vercel.queues/v1`, `vercel.schedules/v1`, `vercel.cron/v1` | Verify components of the exact Git deployment; enable or disable preview schedules via the Vercel Schedules API |
| `vercel.sandbox-host/v1` | Read the project and Sandbox list; attach only after separate workload authorization, quota and pricing evidence |
| `vercel.edge-config/v1` | `POST /v1/global-config`, `GET /v1/global-config`, `GET /v1/global-config/{edgeConfigId}`, `PUT /v1/global-config/{edgeConfigId}`, `DELETE /v1/global-config/{edgeConfigId}` |

The planner advertises `vercel.queues/v1` for at-least-once and delayed queues.
Use the `queue` and `delayedQueue` slot factories to declare topics and their
consumer entries. Each queue depends on its Git function deployment: the
supervisor verifies that exact deployment's queue triggers before reporting the
component ready. There is no standalone queue provisioning path, and the
provider's price is unknown until the hosting budget authority supplies a
verified quote. Queue retirement also requires independently verified drain
and producer fencing.

The `schedule` slot factory declares a private Vercel Schedule with its
function entry and expected jitter. It is selected as `vercel.schedules/v1`
and verified against its owning Git deployment; preview activation and
production routing require the supervisor's separate provider readback.
`createVercelBlobDefinition` describes the native Blob product with unknown
conformance and unavailable custody by default; account evidence, quota,
credentials and a current quote must be verified separately.
`createVercelProjectDefinition` describes an operator-owned project and also
requires separately verified ownership, Git linkage, permissions and costs.
Observing, adopting, updating or linking an existing project requires a
`verifyProjectControl` authorization bound to the exact team, project,
operation, action and desired settings. The resolver rechecks it before each
update or link, and re-reads the project right before linking so a concurrent
link is refused rather than overwritten; a name or repository match alone is
not control evidence. A project found without its recorded physical ID requires
adoption authorization unless it carries the owner's mark, even after a
journaled create: the claim does not bind the observed project to that request. Creation itself needs the team and
operation ID, so the resolver never creates a project it could not manage.
Deleting a project requires its recorded physical ID, team and operation ID,
plus an independently supplied `verifyProjectDeletion` authorization for that
exact scope. A same-name project or matching Git repository is not deletion
authority. Until the host supplies these verifiers, existing-project control
and deletion are refused.

Sandbox host selection does not create a VM. The host must supply fresh proof
for the exact team, project, revision and representative guest/proxy workload:
runtime identity, Sandbox creation permission, capacity for both VMs, and a
complete cost quote. Broker admission and reservation are still required for
each job. Detachment requires an admission fence and drained sessions.

The Git function resolver can receive approved, nonsecret deployment variables
as `environmentVariables: [{ name, value }]`. `parseVercelGitEnvironment`
screens the supported public context and fleet values before the supervisor
records them. The hosting authority must independently verify the signed
Junction context or fleet, and the resolver includes the canonical values in
the operation identity. Raw credentials are not deployment variables.

Vercel renamed the Edge Config REST surface to `/v1/global-config` (the path
parameter is still `edgeConfigId`); the product id keeps the `edge-config` name
the catalog fixes, and the resolver calls the current documented path.

**Schedules and queues are deployment configuration.** Vercel has no API that
creates a schedule or a queue consumer on its own, and static deployments
refuse `vercel.json` by design, so `vercel:cron-job` and `vercel:queue`
placements are executed by a git deployment whose `vercel.json` declares them.
`vercelPlatformDrift(config, planned)` (`src/platform-config.ts`) holds that
file to the plan: every queue has a `queue/v2beta` consumer on its topic, every
scheduled queue has `schedules.<name> = { schedule: <cadence>, topic: <queue> }`,
and nothing else is scheduled. `hobo ci up` refuses to deliver the relay while
there is drift (`HOBO_CI_UP_PLATFORM_DRIFT`).

Blob discovery and project connection use the same storage API as Vercel's
CLI. The resolver requires an explicit team, project ID, region, access mode,
environments and operation ID, plus a durable mutation journal and shared
mutation scope. It connects through OIDC without creating a static read-write
token. A same-name store is refused without its recorded ID, even when it is
connected to the approved project.
Deletion requires that ID, preserves other projects and environments, and only
deletes a store when `deleteWhenEmpty` is explicitly set and its observed count
is zero. The caller must enforce its own retention and writer-quiescence policy.
Once its pinned project is deleted, a missing store reads as absent, and only an
unconnected, verified-empty store may still be deleted. A partial retire keeps
the remaining connection OIDC-only.
An interrupted mutation retains the durable scope as uncertain, except after a
create whose store ID is known, which returns the unfinished outcome above. A refusal that
provably sent nothing (`ResourceMutationNotSentError`) releases it. Recovery needs
independent verification of the provider state and the recorded physical ID;
the current scope has no automatic unlock for an uncertain mutation.

**Endpoints deliberately absent** (`VERCEL_UNRESOLVED_PRODUCT_IDS`):

| Product id | Why there is no resolver |
| --- | --- |
| `vercel.edge-function/v1` | A function is produced by a deployment. Vercel documents no endpoint that creates one as a standalone resource, so there is nothing to converge against. |

The product id stays in the Yard catalog — a Yard declares what can be
allocated, and expressing an offering is not the same claim as deploying it. The
test suite asserts that the set of catalogued rows without a resolver is
*exactly* `VERCEL_UNRESOLVED_PRODUCT_IDS`, so adding a row without a resolver
fails unless the gap is declared.

### Credentials, transport, errors

`credentialRef` is a **locator**, never material. It is parsed with
`parseSecretRef`, so a raw token, a connection string, or an unregistered scheme
is refused with `RESOLVER_CREDENTIAL_NOT_A_REF` and never echoed into the error
message. The value comes from the injected
`resolveCredential(ref) => Promise<string>`; a locator custody cannot answer for
raises `RESOLVER_CREDENTIAL_MISSING` with remediation. The resolved value lives
in a `SecretValue` and is exposed only by the `authorization` header builder.

Every call goes through core's `guardTransport` with
`VERCEL_RESOLVER_TRANSPORT_POLICY`: HTTPS only, `api.vercel.com` only, the
allowlisted path prefixes above, no redirect chasing, bounded body and timeout.
The guard generalizes this package's own `createGuardedTransport` and
additionally speaks the PATCH that a project update requires. Nothing in this
package reaches for a global `fetch`.

A Vercel error body (`{ error: { code, message } }`) becomes
`RESOLVER_PROVIDER_REJECTED` with the provider's message passed through
`redactProviderText`, so a token echoed back in an error cannot reach a log. A
response that is not JSON, or is missing a documented field, becomes
`RESOLVER_OUTPUT_UNPARSEABLE`. A `desired` setting of the wrong type is refused
with `RESOLVER_PRODUCT_UNSUPPORTED` rather than dropped — a silently ignored
setting is a deployment that does not match what was asked for.

## HONEST SCOPE

- **Nothing here proves a live deploy.** The resolvers are exercised only
  against an injected fake transport in `test/resolvers.test.ts`. No test in this
  repo has contacted `api.vercel.com`. A live deploy additionally needs real
  credentials, network egress, and a Vercel account, and none of that is
  demonstrated by a green suite. Treat the endpoint tables above as "written
  against the documented contract", not as "verified against the running API".
- **Product ids are what the factories emit.** Whether a product id is
  registered in a catalog and matches the Yard's provider is checked at
  resolution time, in the selection path — not here, and not by a naming
  convention (ADR-0144 forbids inferring a provider from an id prefix).
- **Standalone edge functions cannot be deployed by this package**
  (`vercel.edge-function/v1`), for the reasons tabled above. A
  deploy that selects them fails closed at resolution with no registered
  resolver, rather than appearing to work.
- **No `replace` path.** A change to a field this package treats as stable is
  not handled by delete-and-recreate; only in-place `PATCH`/`PUT` deltas are
  applied.
- The Drop and sponsored-transfer paths above are unchanged and independent of
  this deployment path.

## Contracts and data models

- `data-models/provider_vercel.proto` — the records this package exchanges at
  the Vercel boundary and hands to `@hobo/claims`: the bootstrap disclosure, the
  transfer-code locator, the project read, the per-item claim record, the claim
  report, sponsor-authority revocation, the rotated database binding, and the
  Drop classification that keeps Drop apart from the sponsored strategy.
- `data-models/provider_vercel.cue` — the invariants over those records: a
  sponsored offer may never declare itself anonymous or carry zero exposure, the
  transfer deadline must equal the issue instant plus the documented 24 hour
  window, a stored locator must be a `hobo-secret://` / `hobo-token://` URI with
  no query string (that is where a code would ride), only the database item may
  owe a binding rotation, and `atomicSuccess` cannot coexist with an outstanding
  item.
- `contracts/provider-vercel-project-resources.pact.json` — hand-authored
  consumer expectations for the `vercel.project/v1` and `vercel.edge-config/v1`
  calls: read a project by name and by id, create it through `/v11/projects`
  plain, owner-marked or Git-linked, read its environment variables, update it, link it to GitHub, delete it,
  and list, create, read, rename and delete a Global Config. No provider has
  verified this pact. `test/resolvers.test.ts` drives both resolvers through
  `pactBackedTransport`, with lifecycles for the reads that change after a
  create, link or delete, and requires every request to match a recorded
  interaction. Malformed bodies, transport throws and lost responses stay
  inline doubles, because no documented response produces them. The pact also
  records the project-route and rolling-release calls that
  `test/traffic-routing.test.ts` replays.
- `contracts/provider-vercel-git-and-preflight.pact.json` — hand-authored
  consumer expectations for the documented project, deployment, team, Sandbox
  list and Global Config reads and writes behind the supervised Git function
  resolver, the Sandbox host preflight, the read-only Git deployment preflight
  and the project and Global Config boundary defenses. Each scenario is keyed by
  its own synthetic bearer token, and a `PactLifecycle` sequences the project
  and deployment reads from absent to created to deleted.
  `test/git-function-resolver.test.ts`, `test/sandbox-host-resolver.test.ts`,
  `test/deployment-preflight.test.ts` and `test/production-boundary.test.ts`
  drive the real code through `pactBackedTransport` and require every request
  to match a recorded interaction. The Sandbox list is sent to
  `vercel.com/api/v2/sandboxes`, the host the driver uses for the documented
  `GET /v2/sandboxes`. Inline doubles remain only for responses the documented
  API cannot produce: a lost deployment response, an incomplete deployment
  inventory, a malformed project link (served after the project read matched), a Global Config without an owner, a
  stalled body, and the GitHub contents reads, which are not Vercel's API. No
  provider has verified this pact.
- `contracts/provider-vercel-project-transfer-api.pact.json` — the consumer
  contract for the documented REST calls: create the transfer request, read
  `accountId` before and after the transfer, the forbidden read that means
  *unreachable by the sponsor*, the missing-`accountId` drift that fails closed,
  and token revocation, including the 404 that stays unconfirmed.
  `test/boundary.contract.test.ts` replays it through the real functions, so an
  interaction nobody exercises is a test failure rather than documentation.
- `contracts/provider-vercel-deployment-components.pact.json` — hand-authored
  consumer expectations for the calls the deployment-owned component resolver
  makes: the project by name and by id (plain, promoted to production, and with
  a preview branch alias), the deployment, its function builds, the team plan,
  production domains and aliases, environment variable metadata, and the
  schedules API (read, enable, disable). `test/deployment-components.test.ts`
  drives the real resolver through `pactBackedTransport`, with a lifecycle that
  moves each schedule between inactive and active on its recorded enable and
  disable calls, and requires every request to match a recorded interaction.
  No provider has verified this pact.
- `contracts/provider-github-repository-contents.pact.json` — hand-authored
  consumer expectations for the raw GitHub content reads (`vercel.json` and
  the function entries at the pinned revision) the same resolver makes. No
  provider has verified this pact.
- `contracts/provider-vercel-management-api.pact.json` — a hand-authored
  consumer contract, written from Vercel's documented REST reference (the
  source URLs and the date they were read are in its `metadata`), for the
  management calls of `src/management-api.ts` (transfer request, project
  ownership read, token revocation) and `src/deployment-client.ts` (production
  target read, promote, rollback, deployment listing).
  If the project is missing, `createDeployment` passes on Vercel's HTTP 404.
  It never retries by creating a project. Call `createProject` explicitly to
  request one. A name conflict (HTTP 409 with code `conflict`) returns
  `created: false` and the provider's reason when available. No provider has verified
  this pact. `test/management-api.test.ts` and `test/vercel-promote.test.ts`
  drive the production code through `pactBackedTransport`, with a
  `PactLifecycle` sequencing the production read-back before and after a
  promotion, and every world must end with no unmatched call and no fidelity
  violation. The responses no documented endpoint produces stay inline doubles
  in those tests: the status-mapping table (418, 503 and the other statuses
  served with one body), a project body missing `id`, a deployment listing with
  id-less, non-object or non-string-meta entries, and a `__proto__` meta key.
- `contracts/provider-vercel-emulator-projects.pact.json` — a hand-authored
  consumer contract, written from Vercel's documented REST API, for the project
  calls the project resolver makes (find by id or name, update, delete, create)
  and the project lookup and file upload `createVercelDeploymentEmulator`
  forwards to `projectFetch`. Its metadata lists the documentation pages it was
  written from. `test/emulator.test.ts` and `test/deployment-emulator.test.ts`
  replay it. No provider has verified this pact.
- `contracts/provider-vercel-blob-storage.pact.json` — hand-authored consumer
  expectations for the Blob storage calls: list and read stores, create a
  private store, connect it to the project through OIDC, widen and narrow the
  connection, disconnect, and delete the empty store. It also records the
  stores the resolver must refuse or keep: two stores with one name, an
  integration store, a store in another region, a connection holding a
  read-write token, a store another account owns, a store that holds objects
  or another project's connection, and a pinned project the team no longer
  has. It follows the Vercel REST reference for stores and projects and the
  Vercel CLI's store listing and connection calls, cited in its metadata.
  `test/blob-resolver.test.ts` drives the real Blob resolver through
  `pactBackedTransport` across those states and requires every request to
  match a recorded interaction. The only inline doubles rewrite a response the
  pact already served, to model a lost create response and incomplete,
  inconsistent or malformed provider answers no documented call returns. No
  provider has verified this pact.
- `contracts/provider-vercel-static-deployments.pact.json` — hand-authored
  consumer expectations for the static deployment calls: the scoped project
  read, the deployment list before and after the operation, the inline-file
  preview create, the deployment read and delete, and the credential-free read
  of the served bytes. `test/deployment-resolver.test.ts` drives the real
  resolver through `pactBackedTransport` from create to delete. No
  provider has verified this pact.

Neither the proto nor the CUE is compiled at runtime: this package declares no
`data-models/buf.yaml` and imports no generated `*_pb.ts`. Where a TypeScript
declaration shares a name with a message, the declaration carries a
bare `parallel-type-allowed:` marker. The CUE tests run the pinned cue v0.18.0
from `cueBinary()` in `@hobo/repo-root` and fail when it is missing.

Fields of a parsed Vercel response or `desired` record are read as own
properties only, so an inherited name such as `constructor` reads as missing.

## Architecture evidence

**Parse, don't validate.** Untrusted provider bytes cross exactly one boundary
and come out as parsed derived types, or they do not come out at all:
`createProjectTransferRequest` seals the transfer code into a `SecretValue`
behind a custody locator instead of returning a string, `getProject` refuses a
body without the documented `accountId`, `verifyTransferAcceptanceCallback`
checks the HMAC before it reads a field, `buildClaimAction` rejects a non-HTTPS
`returnUrl`, and `rotateAssociatedResourceBinding` builds its binding through
`parseCapabilityBinding` + `parseSecretRef`. Downstream functions take those
derived domain types, so there is no second place where a raw payload is
re-checked. The direct-HTTPS path adds three more boundaries and no exceptions:
the slot factories return `slotBinding(…)`, every resolver entry point re-parses
its input with `parseResolveRequest`, and a REST body becomes a derived
`ProjectView` / `EdgeConfigView` or a typed `RESOLVER_OUTPUT_UNPARSEABLE`
refusal — never a half-parsed record.

## Event architecture

This package owns strategy and data; it owns no lifecycle. The facts it produces
flow through the shared claim plane in `@hobo/claims`:

- **Commands.** `sponsoredProjectTransferBootstrapCommands` and
  `sponsoredProjectTransferClaimCommands` compile observations into claim
  **commands** — `ReserveGuestLease`, `RecordProvisionedSubject`,
  `BeginClaimItem`, `ObserveClaimItem`, `VerifyOwnership`,
  `RotateCapabilityBinding`, `RevokeBootstrapAuthority`, `CompleteClaimItem`,
  `CompleteClaimBundle`. Two `RecordProvisionedSubject` commands, because the
  project and the Prisma database are separate ownership facts from the moment
  they exist.
- **Actor.** `runSponsoredProjectTransferClaim` folds those commands through
  `reduce`, the pure core of the claim coordinator **actor**. The completion
  attempt is unconditional on purpose: whether a bundle may be called complete is
  the reducer's ruling, not this driver's.
- **Events.** The reducer returns the **events** the host appends —
  `GuestLeaseReserved`, `ProviderSubjectProvisioned`, `ClaimStatusObserved`,
  `OwnershipVerified`, `CapabilityBindingRotated`, `BootstrapAuthorityRevoked`,
  `ClaimItemCompleted`, `ClaimBundleCompleted`, or `ClaimRepairRequested` when
  the project moved and the database did not. `assertNoSecrets` refuses to append
  a payload carrying a claim URL or a code, which is why this package deposits
  the claim action into the one-time action store before anything is emitted.
- **Event store.** Those events land in HoBo's durable **event store** (SQLite
  behind the `@hobo/core` ports by default, ADR-0135). Provider effects — the
  transfer request, the project read, the token deletions — happen outside that
  transaction, keyed by an idempotency key and recovered by
  `observeOrAdoptProject`, so an ambiguous timeout adopts rather than
  double-creates.
- **Projection and materialized view.** Folding the claim stream produces the
  claim-bundle **projection**: the **materialized view** that answers what is
  claimed, what is outstanding, and when the 24 hour code expires.
  `SponsoredClaimReport` is this package's honest slice of that view.
- **Snapshot and read store.** Periodic **snapshots** of that fold back the
  **read store** `hobo claim` queries for current status, so an operator asking
  whether the deployment changed hands reads a projection, never a live Vercel
  call — and never the claim URL, which lives only in custody.

### Production deployment and temporary API boundary

Use `createVercelProductionAdapter(options, transport, credentialRef)` for an
existing staged production deployment. Pass the team ID, project ID, selected
deployment ID, expected previous deployment ID (or `none` for first use) and
the complete set of verified production domains to `inspect`. A selection
covers up to 100 domains. Automatic domain assignment must already be off.
The host authorizes project access through `verifyProjectControl` and resolves
credentials from a secret locator.

The client's `listProjectDeployments` builds each deployment's `meta` with
`Object.fromEntries`, so a meta key such as `__proto__` stays data.

`promote(selection, operationId)` moves a ready staged production revision.
`restore(selection, operationId)` selects a former production ID with the
currently serving ID as the expected previous deployment. Both require the
host's durable mutation journal and project mutation scope. Keep the same
operation ID when checking a pending job. After an interrupted response, call
`reconcile(selection, operationId, action)` with the original `promote` or
`rollback` action. It reads the existing claim and provider state using GET.
A matching completed job and all serving aliases allow the host to acknowledge
that operation and reconcile its project guard. A conflicting job or alias change
requires a new inspection. The `serving` result confirms the provider target,
readiness and domain mappings. Verify application health separately.

`vercelResolvers(options)` also registers `vercel.static-deploy/v1`. This product
uploads an immutable UTF-8 static artifact into an explicitly identified,
already-owned project using `POST /v13/deployments`. It leaves `target` unset so
creation produces a preview; Station controls traffic independently. Desired
properties are `projectId`, `name`, `operationId`, and a map of absolute file paths
to UTF-8 contents in `files`. Executable build configuration is refused.

All create POSTs require a host-owned `ResourceMutationJournal` with
`persistence: "durable-cas"`. An uncertain POST is discovered by the immutable
operation marker through bounded `GET /v7/deployments` pagination; it is never
blindly replayed. A pinned missing resource is not recreated. Independent
`GET /v13/deployments/{id}` must match project and team, reach a terminal native
state, and, for ready observations, fetch the actual bytes from its immutable
HTTPS deployment origin. Only those observed bytes produce `artifactDigest`.
A deployment acknowledgement, graph marker, or HTTP 200 alone is not application
health or final billing evidence. `DELETE /v13/deployments/{id}` uses native scope
and can retire an unhealthy artifact without relying on its public HTTP endpoint.

`VercelResolverOptions` accepts `mutationJournal`, optional credential-free
`artifactTransport`, and aggregate `maxArtifactBytes` / `maxArtifactFiles` limits.
The authenticated project and Edge Config resolvers require the same durable
journal for creation, reject foreign native identities and unknown settings,
and independently check ownership before deletion. Project and Edge Config
outputs do not assert a running application.

The SDK now reports `supportsAnonymousTemporaryDeploy: false`. Vercel documents
logged-out Drop and `vercel deploy --temporary`, but HoBo implements neither.
The former CLI fallback used an ambient login, deployed with `--prod`, invented a
dashboard claim link and local expiry, and mislabeled the result anonymous. It
has been removed. Calling
`createVercelDropCliTransport()` has no subprocess or account side effect and
refuses deployment. An explicitly injected temporary transport must provide a
native deployment ID, an observed claim-deployment action, explicit anonymous
authority and a provider-reported bounded expiry. Local materialization rejects
traversal, configuration files, duplicate paths and oversized artifacts and uses
a new isolated directory. The authenticated resolver remains available for
account-backed deployment; anonymous acceptance does not exercise that path.

The compute manifest publishes `vercel.static-deploy/v1` explicitly.
`createVercelStaticDeployDefinition()` and `VERCEL_DEFINITIONS` expose the
matching static/hosted semantics and executor. `staticDeployment({projectId})`
is the default Yard web offering. `project()` now uses the control-resource
profile `web.project/v1`, so a project without a deployed artifact cannot
satisfy hosted application readiness. An explicitly configured project remains
available as a control resource. The compute capability no longer claims SSR
from a static-only deployment driver.

`data-models/anonymous_deployment.proto` owns injected temporary deployment
evidence, and the runtime contract derives its generated type. Its CUE schema
and executed positive/negative fixtures refuse invented anonymity, dashboard
links masquerading as ownership claims, and unreported expiry. The package now
opts into scoped Protobuf generation with `data-models/buf.yaml`. Native account
creation and deployment remain account-required and are not labeled live-tested
by anonymous acceptance.

A scoped ready deployment read also publishes `servingEndpoint` from the
validated immutable deployment origin after fetching its artifact. Pending and
failed deployments, project records, and guessed aliases provide no serving
endpoint proof. Endpoint metadata never substitutes for artifact or business
health evidence.

## Delivery coverage (ADR-0182: I14)

`VERCEL_HOSTING_COVERAGE` (contract `hobo.provider-hosting-coverage/v1`,
`data-models/hosting_coverage.{proto,cue}`) states, for every catalogued
product, a shipped resolver (`vercel.blob/v1`, `vercel.edge-config/v1`, `vercel.project/v1`,
`vercel.static-deploy/v1`) or a typed refusal with remediation
(`vercel.edge-function/v1`);
`vercelProductRefusal(productId)` returns the `RESOLVER_PRODUCT_UNSUPPORTED`
error. `VERCEL_TRAFFIC_ROUTING_PROFILE` is the audited profile, byte-equal to
`@hobo/fleet-connectivity`'s: `edge.canary` (Rolling Releases), `edge.path`,
`edge.header`, with `inprocess.weighted` as the Station-side fallback; the
other fourteen portable offerings are declared absent with a reason
(`VERCEL_TRAFFIC_ROUTING_ABSENT`). `vercelResolverRegistry` takes optional
`metrics` + `nowMs` and then emits `hobo.cd.resolver.operations` and
`hobo.cd.resolver.duration` for every call.

## Runbook

| Symptom | Meaning | Action |
|---|---|---|
| `RESOLVER_PRODUCT_UNSUPPORTED` for `vercel.blob/v1` | required team, project, environment, or durable coordination is missing | supply the approved binding and durable journal and mutation scope |
| `RESOLVER_PRODUCT_UNSUPPORTED` for `vercel.edge-function/v1` | functions ship inside a deployment | deliver them with the project deployment |
| a canary is lowered to `inprocess.weighted` | Rolling Releases were not realizable for the plan | check the two mapped deployment ids; the rung is recorded (`rollout.Lowered`) |
| no `hobo.cd.resolver.*` metrics | the registry was built without `metrics` and `nowMs` | pass both; a sink without a clock is refused |

## Deployment test emulator

`@hobo/cloud-vercel/testing` exports `createVercelDeploymentEmulator` for
in-process tests. Give it a synthetic team and token and an in-process
`projectFetch`, such as the `fetchImpl` of a `pactBackedTransport` world over
`contracts/provider-vercel-emulator-projects.pact.json`, then seed the project
identity that `projectFetch` answers for. It exposes both `fetch` and HoBo's
`HttpTransport`, backed by the same isolated state. The adapter forwards project
lookup and file uploads to `projectFetch` and supplies the deployment behavior
itself. It supports one synthetic team selected by `teamId`; slug scope and
duplicate team IDs are refused. It never chooses a network transport itself;
`projectFetch` must answer in-process, not reach the real provider.
The `HttpTransport` uses HoBo's bounded fetch adapter and forwards its abort
signal to `projectFetch`. An upstream operation that ignores cancellation can
still have an uncertain outcome; delayed responses do not update the overlay.
The emulator bounds each request body, `fetch` response, and deployment's
aggregate file content to 32 MiB.

The supported slice uploads content addressed by SHA-1, creates file-based preview
or staged production deployments, reads and lists them, serves the saved source
bytes from synthetic deployment origins, and moves existing production aliases.
`seedDeployment`, `seedAlias`, `setState`, and `failNext` let tests model an
earlier deployment, project production aliases, build completion, and a response
lost before or after an operation. API-created deployments start in `BUILDING`
unless `initialState` overrides it; seeded deployments default to `READY` unless
their `state` is set. Use `setState` to complete a simulated build. A staged
production deployment receives no
production alias automatically. The simulated project promotion and rollback
endpoints immediately move the project's seeded production aliases; the provider
may process those operations asynchronously. Manual alias assignment to a staged
deployment is refused because this double does not model how Vercel updates its
production substate in that case. A manual assignment to an already promoted
deployment only moves the named alias. Preview promotion is unsupported; Vercel
can rebuild previews with production settings, which the emulator does not
simulate. It does not require or create a Git-connected project.

This is a deterministic test double, not evidence of Vercel behavior: it does
not unpack source archives, build source, execute functions, model billing or
real credentials, enforce provider permissions, reproduce timing or eventual
consistency, or implement all Vercel APIs. Automatic production domain
assignment, Git-source creation, and unrecognized routes are refused. Reserved
source-archive paths are refused unless the opaque seam below is enabled. File
and alias state is process-local and is not durable. A synthetic lost response does not prove that
a real provider request is terminal. `test/deployment-emulator.test.ts`
exercises the HoBo resolver through the shared transport and the staged
upload, project-promotion, rollback, and alias flow. These fixtures do not prove
that a live provider has accepted or finished a promotion.

A minimal fixture replays the package's pact with `@hobo/testing-contract-harness`
and `@hobo/testing-core` as test dependencies:

```ts
import { readFileSync } from "node:fs";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { pactBackedTransport } from "@hobo/testing-core";
import { createVercelDeploymentEmulator } from "@hobo/cloud-vercel/testing";

const path = "contracts/provider-vercel-emulator-projects.pact.json";
const world = pactBackedTransport(
  parsePactDocument(JSON.parse(readFileSync(path, "utf8")), path),
);
const emulator = createVercelDeploymentEmulator({
  teamId: "team_fixture",
  token: "synthetic-vercel-token",
  projectFetch: world.fetchImpl,
});
emulator.seedProject({ id: "prj_fixture", name: "sample", teamId: "team_fixture" });
```

Pass `emulator.fetch` or `emulator.transport` to the service under test, and
check that `world.countUnmatched()` is 0 and `world.fidelityViolations()` is
empty when it finishes.

For tests of the source uploader, `opaqueSourceArchives: true` accepts exactly
one `.vercel/source.tgz.part1` reference whose uploaded bytes, SHA-1 and size
match. `readOpaqueArchive` returns a copy of those opaque bytes. The emulator
does not extract or validate the archive and returns 501 for its application
paths. A test can call `setSyntheticResponses` to supply explicitly synthetic
responses, such as health endpoints, for a staged archive deployment; those
responses are test fixtures, not evidence of an extracted or built application.

## Ordering

A stored claim action refuses a deadline that is not after `issuedAt`, compared as instants with `compareInstants` from `@hobo/core/order`.
