# @hobo/cloud-npm

The npm realizer for HoBo.CD:
it realizes one **published package version** on an npm-compatible registry —
`registry.npmjs.org`, GitHub Packages (`npm.pkg.github.com`) or a Verdaccio
origin — from a build tarball, through the existing `ResourceResolver` port
of `@hobo/core`. No provider port methods are added, no SDK is used and no
shell resolver runs (decision R2): every call is an HTTPS request through the
host's `HttpTransport`, wrapped in `guardTransport` pinned to the bound
registry.

| Export | What it does |
|---|---|
| `npmResolverRegistry(options)` / `createNpmResolvers(options)` | The resolver registry with the one product `npm.package-version/v1`. |
| `NPM_TRAFFIC_ROUTING_PROFILE`, `NPM_TRAFFIC_ROUTING_ABSENT` | Provider `npm`, no offering, no fallback; every TrafficRouting offering declared absent with its reason. |
| `NpmVersionConflictError`, `NPM_CONFLICT_REASONS` | The typed immutable-version conflict (`RESOLVER_PROVIDER_REJECTED` plus a closed `reason`). |
| `NpmOtpRequiredError`, `NPM_OTP_REMEDIATION` | The typed 2FA refusal (`RESOLVER_CREDENTIAL_MISSING`) for a `401` with `www-authenticate: OTP`. |
| `npmProductRefusal(productId)` | The typed `RESOLVER_PRODUCT_UNSUPPORTED` refusal for any other product, including `npm.package-unpublish/v1` (refused by policy). |
| `parseNpmRegistryBinding`, `parseNpmTarball`, `parseProvenanceBundle`, `compareIntegrity` | The parse boundaries, exported for hosts and tests. |

## Binding

The host binds everything a plan must not choose:

```ts
npmResolverRegistry({
	registry: { kind: "npmjs" }, // | { kind: "github-packages" } | { kind: "verdaccio", origin: "https://npm.internal:4873" }
	auth: "token",               // | "oidc-trusted-publishing" (npmjs only) | "anonymous" (observe only)
	resolveCredential,           // the CredentialResolver: credentialRef -> token or CI OIDC ID token (never called when anonymous)
	artifacts,                   // the artifact store (structurally ArtifactStore.get from @hobo/cd-core)
});
```

Desired state (`ResolveRequest.desired`, `NpmPackageVersionDesired` in
`data-models/`):

| Key | Meaning |
|---|---|
| `registry` | Must equal the bound registry origin, else refused. |
| `packageName`, `version` | Must equal the `package.json` inside the tarball. SemVer without build metadata. |
| `distTag` | Required, explicit. Moving it is the promotion lever. |
| `artifactDigest` | `sha256:` digest of the build tarball in the artifact store. |
| `artifactCoordinate` | Optional `store://<backend>/<digest>`; must name the same digest. |
| `provenanceDigest` | Optional digest of the Sigstore bundle blob (npmjs only). |
| `access` | Directive: `public` / `restricted`. Sent only with the first publish of a package that has no document in the registry, never for an existing one. |
| `deprecationMessage` | Directive: the message `delete` deprecates with. |

## Behavior

- **Converge (`reconcile`).** Read the tarball from the artifact store by
  digest and re-hash it; read `package.json` out of the tarball; observe the
  packument at the origin (`GET /<name>?write=true`). Then:
  - version absent → `PUT /<name>` with the npm publish document: the tarball
    as a base64 attachment, `dist.integrity` (sha512) and `dist.shasum`, the
    dist-tag set explicitly, and the provenance bundle as
    `<name>-<version>.sigstore` when the build carries one;
  - version present and `dist.integrity` matches the build bytes →
    nothing is published. A dist-tag that is absent or points elsewhere is
    set with `PUT /-/package/<name>/dist-tags/<tag>`. With a recorded id the
    action is `update` when the dist-tag moved, which includes a rollback to an
    older version, `noop` when the id names this version, and `adopt` when it
    names another one and nothing was left to do. Without one it is `adopt`
    with `unproven: true`: see
    [Which versions and dist-tags HoBo changes](#which-versions-and-dist-tags-hobo-changes);
  - version present with other bytes, or published and later unpublished
    (a `time.<version>` entry, or listed in `time.unpublished.versions` when
    the whole package was unpublished) → `NpmVersionConflictError`. Versions
    are immutable; nothing is ever overwritten.
- **Observation decides (I5).** Every mutation is followed by an uncached
  `GET /<name>?write=true`, and `create`/`update` are reported only from it.
  npmjs serves plain packument GETs from its CDN (`cache-control: public,
  max-age=300`, `cf-cache-status: HIT`), so a plain read can miss a publish
  for up to five minutes; `?write=true` reaches the origin
  (`cf-cache-status: DYNAMIC`). Every read of `reconcile` and `delete` is
  uncached, because it decides what may be written. A lost reply, a timeout or
  a 5xx is an ambiguous outcome resolved by that observation: if the registry
  shows our bytes, it converged; if not, the reconcile is refused as "not
  observable" and the next pass publishes again. A 4xx is a definite refusal,
  so a version that is there afterwards came from another writer: with the
  build's bytes the outcome is `adopt` with `unproven: true`, never `create`.
- **Access.** npm changes the visibility of an existing package when a publish
  names an `access`
  ([npm publish](https://docs.npmjs.com/cli/v11/commands/npm-publish#access),
  checked 2026-12-26). HoBo therefore sends it only when the uncached read
  answers 404. A package whose versions were all unpublished still has a
  document, so none is sent for it either.
- **Observe (`read`).** `GET /<name>`; compare `dist.integrity` (sha256/384/512
  SRI) and `dist.shasum` with the build bytes and the dist-tag with the
  version. `undefined` when the version was never published.
- **Delete = deprecate.** `GET /<name>?write=true`, then `PUT /<name>` with the
  packument whose version carries `deprecated`, then observe it. Absent is
  already retired. A version with other bytes is never deprecated. Unpublish
  is refused by policy: it breaks every lockfile that pinned the version and
  the version can never be reused.
- **Promotion.** Promoting builds from `candidate` to `stable` is a reconcile
  with `distTag: "stable"`: one dist-tag move, never a rebuild or republish (I1).
  Moving a tag that exists needs the recorded id of the version it names now, or
  its name in `imports`.
- **Provenance.** The bundle is bound to the tarball before upload: its DSSE
  in-toto statement must name `pkg:npm/<name>@<version>` with this tarball's
  sha512, else the reconcile is refused locally instead of by the registry.
  Signatures are verified by the registry. HoBo's own releases produce the
  bundle with `signNpmProvenance` from `@hobo/cd-npm-signer` (keyless
  Sigstore in the release job; the statement npm's client builds) and record
  it in the build as `<package>@<version>.sigstore`. Only npmjs accepts
  provenance; elsewhere it is `RESOLVER_PRODUCT_UNSUPPORTED`.
- **Credentials (I9).** `credentialRef` resolves through the host. In
  `oidc-trusted-publishing` mode it yields the CI's OIDC ID token, exchanged at
  `POST /-/npm/v1/oidc/token/exchange/package/<name>` for a short-lived
  publish token. In `anonymous` mode no
  credential is resolved and no `authorization` header is sent: `read`
  observes a public package, and `reconcile`/`delete` are refused
  (`RESOLVER_CREDENTIAL_MISSING`) before any request. No token reaches an
  outcome, an error, a record or a log; registry error bodies are never
  quoted.
- **Auth failures.** `www-authenticate` is parsed as npm-registry-fetch does.
  `401` with `Basic, Bearer` (npmjs's challenge for a bad or under-privileged
  token) is `RESOLVER_CREDENTIAL_MISSING` "re-issue the credential". `401`
  with `OTP` (or a body asking for a "one-time pass") is
  `NpmOtpRequiredError`: the account enforces 2FA on writes, so re-issuing
  the same kind of token cannot help; bind an automation token, a granular
  token with bypass-2FA, or use OIDC trusted publishing.

### Which versions and dist-tags HoBo changes

npm has no field on a version or a dist-tag that could name its owner, so the
proof is the physical id the deployment recorded, `<name>@<version>`. The host
passes it as `ref.physicalId`. An outcome with `unproven: true` found the
build's bytes without that proof, and the host does not record its id.

The operator can hand over what existed before HoBo with the request's
`imports`; desired state cannot. A dist-tag is named `<name>@<dist-tag>`, such
as `@acme/widget@latest`, and a version `<name>@<version>`. A bare `latest` does
not match, and a refusal names the entry to add. Importing a dist-tag lets HoBo
move it and proves nothing about the version it moves to.

| On the registry | Recorded id | Result |
|---|---|---|
| neither the version nor the dist-tag | any | published and tagged |
| the version, with the build's bytes | a version of the package | kept, and recorded as this deployment's |
| the version, with the build's bytes | none | `reconcile` keeps it, sets the dist-tag if it is absent, and answers `adopt` with `unproven: true`; `delete` answers `RESOLVER_OWNERSHIP_UNPROVEN` |
| the dist-tag at another version | names that version | moved |
| the dist-tag at another version | none, or another version | `RESOLVER_OWNERSHIP_UNPROVEN` before anything is published, unless the dist-tag is imported |

`delete` deprecates only the version the recorded id names, or an imported one. Publishing a new
version into an existing package needs the registry's publish rights and no
further proof, because it changes no version that is already there. A recorded
id of another package is refused.

What this does not cover:

- With a recorded id of another version, a version someone else published with
  exactly the build's bytes is recorded as this deployment's, because it looks
  the same as an interrupted move or a rollback.
- A first release that landed but was not recorded stays unproven. Import
  `<name>@<version>` to let a later `delete` deprecate it.
- A registry that answers 404 for a package the credential may not read looks
  like one without the package, so `access` is sent. Whether npmjs then accepts
  the publish has not been tested.
- npm documents no conditional dist-tag write. A tag another writer moves
  between the read and the write is overwritten.
- A registry may add the `latest` dist-tag to a package's first version by
  itself. A deployment that declares `latest` for a later version then needs
  the recorded id of that first version, or `<name>@latest` in `imports`.

### Scoped names

HoBo sends scoped names unescaped (`/@scope/name`) for registry reads and
writes. The OIDC exchange uses `@scope%2fname` because only that form routes.
The shared transport guard permits only the exact exchange path built from the
validated name; encoded dots, backslashes, nested escapes and traversal remain
forbidden. Evidence, probed against
`registry.npmjs.org` on 2026-11-12 with unauthenticated or invalid-token
requests (recorded in the pact metadata):

| Route | Unescaped | Escaped | Verdict |
|---|---|---|---|
| `GET /<name>` (packument, also `?write=true`) | 200 | 200, same document | routes |
| `GET /-/package/<name>/dist-tags` | 200 | 200, same body | routes |
| `PUT /-/package/<name>/dist-tags/<tag>` | 401 `Basic, Bearer` | 401 `Basic, Bearer` | same auth check; success not captured |
| `PUT /<name>` (publish, deprecate) | 401 `Basic, Bearer` | 404 for a new package | reaches an authenticated handler; success not captured |
| `POST /-/npm/v1/oidc/token/exchange/package/<name>` | 404 `ResourceNotFound` | handler answers | **does not route** |

The release candidate Camp uses GitHub Actions OIDC for scoped packages.
An authenticated scoped publish and dist-tag move still require a live test:
the registry routing probes above did not perform a successful write.

## Architecture notes

- **Parse, don't validate.** The registry binding, the request, the tarball
  and the provenance bundle each cross one parse boundary and come out as a
  derived type (`NpmRegistryTarget`, the internal target, `NpmTarball`,
  `NpmProvenanceAttachment`); nothing downstream re-checks a raw value.
- **Command/event placement.** This package is a pure resolver: it issues no
  commands, appends no events and owns no actor, event store, projection,
  materialized view, snapshot or read store. The CD reconciler (the per-Camp
  actor in `@hobo/cd-core`) owns the command (converge Set), appends the resulting
  events to its durable event store and folds them into its status read store;
  the registry itself is the only state this package reads, so recovery needs
  no snapshot.
- **Contracts and data models.** `contracts/provider-npm-registry.pact.json`
  (consumer `HoBoCdReconciler`, provider `NpmCompatibleRegistry`) is served to
  every test by `test/support/world.ts` (exported to other tests as
  `@hobo/cloud-npm/testing/world`) and checked by
  `test/contract.test.ts`; `data-models/provider_npm.proto` and
  `provider_npm.cue` are vetted against real reconcile records by
  `test/surface.test.ts`.

## Tests

`pnpm --filter @hobo/cloud-npm test` runs offline against the npm registry
pact and real `npm pack` fixtures (`test/fixtures/*.tgz`).
The tarballs, their package names, `fixture` and `digestOf` are the
`@hobo/cloud-npm/testing` entry, which reads `test/fixtures` from beside
`src` or `dist`, so another package's tests import them by name.
`test/support/world.ts` serves the pact through `pactBackedTransport` from
`@hobo/testing-core`; each named scenario is a `PactLifecycle` that picks which
recorded interaction answers each request as publishes, dist-tag moves and
deprecations land. A lost or connection-reset reply comes from
`chaosTransport`, and a reply the pact cannot hold replaces the recorded one
only after the pact has matched the request. Every test asserts that no
request went unmatched and that no request broke the recorded headers or
bodies. `test/contract.test.ts` checks that every interaction answers some
scenario, and replays the pact through `pactBackedTransport` in those
scenarios, asserting the interactions it serves in order. The CUE lane resolves the pinned `cue` v0.18.0 through `cueBinary()` from
`@hobo/repo-root` and fails without it. The
live lane is `apps/cli/test/live-npm.test.ts` in `@hobo/cli`, because it
reads its token as `owner://NPM_TOKEN` through the owner store session and
never from the environment. It is read-only and skips visibly until HoBo MCP's
`choose_secret_store` has established that session and
`HOBO_NPM_LIVE_REGISTRY`, `HOBO_NPM_LIVE_PACKAGE`, `HOBO_NPM_LIVE_VERSION`,
`HOBO_NPM_LIVE_DIST_TAG` and `HOBO_NPM_LIVE_TARBALL` name the version. Adding
`HOBO_NPM_LIVE_PROMOTE_TAG=<scratch tag>` (scoped package) opts into one real
dist-tag move through the unescaped route.

The package `typecheck` covers every file under `test/`.

## Runbook

| Symptom | Meaning | Action |
|---|---|---|
| `NpmVersionConflictError` `npm-version-integrity-mismatch` | The registry already holds different bytes under this version. | Do not retry. Bump the version, build a new build and promote it. Investigate how the other bytes got published. |
| `RESOLVER_OWNERSHIP_UNPROVEN` for a version or dist-tag | It exists and the request does not record it. | Release under a new version or another dist-tag, or add the name the message gives to the deployment's imports. |
| `NpmVersionConflictError` `npm-version-previously-unpublished` | The version was unpublished; npm never accepts it again. | Publish under a new version. |
| `RESOLVER_PROVIDER_REJECTED` "is not observable on the registry (the reply was lost)" | A publish or dist-tag move had an ambiguous outcome and the registry does not show it yet. | Reconcile again: the next pass publishes the version if it did not land. If it landed, the pass finds the build's bytes and answers `adopt` with `unproven: true`; import `<name>@<version>` if HoBo should be able to deprecate it. npmjs reads can lag a publish by seconds. |
| `RESOLVER_PROVIDER_REJECTED` "is not observable … HTTP 403" | The registry refused the publish and does not hold our bytes. | Check the credential's publish rights and the package's scope/owner; for GitHub Packages the scope must be the owning org or user. |
| `RESOLVER_CREDENTIAL_MISSING` | The credentialRef resolved to nothing usable, or the registry answered 401/403 to a read. | Re-issue the token behind the credentialRef in the credential resolver. |
| `NpmOtpRequiredError` "demands a one-time password (2FA)" | The token's account enforces 2FA on writes (`www-authenticate: OTP`). | Bind an npm automation token or a granular access token with bypass-2FA; on npmjs prefer OIDC trusted publishing. Re-issuing the same token kind does not help. |
| "npm OIDC token exchange returned HTTP 4xx" | npm has no trusted publisher matching this CI identity, or the package does not exist yet. | Configure a trusted publisher for the package on npmjs.com (repository, workflow, environment). Publish the first version with a token. |
| "is not in the artifact store" / "do not hash to the build digest" | The tarball or bundle blob is missing or corrupt. | Re-put the build output into the artifact store and re-record the build; nothing was published. |
| "does not attest … with this tarball's sha512" | The provenance bundle belongs to other bytes. | Attach the bundle generated for this exact tarball. |
| `RESOLVER_PRODUCT_UNSUPPORTED` for provenance, OIDC or an unscoped name | The bound registry lacks that capability. | Drop `provenanceDigest`, use token auth, or scope the package, per the registry table in `src/registry.ts`. |
| Rollout refused for traffic routing on an npm Camp | The npm profile declares no TrafficRouting offering. | Express staged release as dist-tag channels (`candidate` → `stable`) in the pipeline instead. |
