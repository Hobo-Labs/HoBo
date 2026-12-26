# @hobo/registry

The Registry catalog service. The catalog engine —
provider registration/approval facts, the event-backed planner registry fold,
and the `registry-catalog` projection — already lives in `@hobo/control-plane`
(`packages/internal/core/control-plane/src/registry/catalog.ts`); this package re-exposes that
surface unduplicated and adds the missing thirds:

- **Manifest ingest** — `ingestBundleManifest(raw)` parses an untrusted,
  schema-versioned bundle manifest into a typed record and produces the
  `registry.BundleImported` fact body; malformed documents reject with typed
  errors, never a partial import.
- **Signature/provenance verification** — `verifyBundleProvenance` reuses the
  `@hobo/identity-core` issuer/verify surface (`JwtSvidIssuer` mints the
  attestation, `verifyJwtWithJwks` checks it) plus SLSA-shaped in-toto
  provenance statements (subject digest + predicate). Verification is
  credential/key-gated and fail-closed: an unverifiable signature or
  provenance NEVER passes, and a missing verifier is an explicit
  `"unverified"` status — never a silent pass.
- **Search/index** — `toIndexEntry` + `searchBundles`: a small pure in-memory
  index over ingested bundles (by name, capability, provider) with
  deterministic ranking and codepoint tie-breaks.

- **Marketplace** — `@hobo/registry/marketplace` reads a registry's list of
  entries and says, for one signed-in viewer, who published each one and what
  evidence stands behind it.

## Marketplace

`httpListingSource(registry)` reads `/.well-known/hobo-registry/listings.json`
over HTTPS, or over plain HTTP from a loopback address with a port. It follows
no redirects. `openMarketplace({ listings, trust, viewer, now })` then offers
`search({ name, capability })` and `get({ publisher, name, version })`.

The registry is not trusted. The operator's `MarketplaceTrust` record names each
publisher, its tier, its signing keys and the builders it may use, and the
reviewers whose results count. A publisher's name and tier never come from the registry.

| State | Meaning |
| --- | --- |
| `installable` | Every kind of evidence is verified and current. |
| `preview-only` | Some evidence is missing, expired or failed, or the publisher is a generated sandbox. |
| `deprecated`, `yanked` | The registry withdrew the version and gave a reason. |
| `refused` | The signature, digest, name, version or build statement does not match. Only the reason is given, none of the contents. |

The evidence covers publisher identity, build provenance, conformance and
security review. A review counts only when a configured reviewer signed
`evidenceDigest(record)` for that exact version, so a publisher cannot vouch for
itself. Build provenance counts only when an accepted builder signed the
statement's `stableDigest`. The newest review of each kind decides. When
reviews share an issue time, a failure takes precedence. For the same outcome,
the review that expires first decides, counting the signature's expiry too.

A private publisher belongs to one organization in one tenant. Its entries are
dropped before any check for every other viewer, and `get` answers as if they did
not exist. Pass `report` to hear why a registry could not be read, and about
unreadable listings and unknown publishers, which are never shown.

A registry can hold back a withdrawal or a failed review, and that cannot be
detected from the list alone. Run the registry yourself or trust who does.

The formats are in [`data-models/marketplace.cue`](./data-models/marketplace.cue).

**Honest scope note:** the mutating admin surface of `hobo registry add`
lives in the CLI (`apps/cli/src/registry-add.ts`), where it registers a
provider described by a `@hobo/manifest-provider` data file; bundle import
through this package's engine is not wired to it yet. It appends nothing itself — callers own
the event-store write.

Wire forms of the bundle manifest, `BundleImported` fact, provenance
statement, and index entry are pinned in
[`data-models/registry.proto`](./data-models/registry.proto) (+ CUE bounds);
the documents a bundle source serves are recorded in
[`contracts/pacts/registry-boundary.pact.json`](./contracts/pacts/registry-boundary.pact.json).
`test/registry-boundary.pact.test.ts` replays them through ingest and
provenance verification. Nothing here fetches a single bundle's documents, so
those recorded paths and headers are the caller's to honour. The recorded list of
entries is read by `httpListingSource`.

## Architecture evidence

Untrusted manifests and provenance documents become parsed derived types at
the boundary — `ingestBundleManifest` and `parseProvenanceStatement` follow
parse, don't validate — unknown schemas, malformed capabilities, and
SLSA v1 predicates without a builder ID or build type fail closed with typed errors.
The parser reads `predicate.runDetails.builder.id` and
`predicate.buildDefinition.buildType` from the statement. The command → event
pipeline is shared with `@hobo/cloud`: the `hobo registry` commands produce
`provider.Registered` / `provider.Approved` / `registry.BundleImported`
facts, the caller's actors append them to the event store, and the
re-exported `registryCatalogProjection` materialized view / projection (with
snapshots feeding read stores, rebuildable from zero) exposes catalog
history; the search index here is a pure in-memory read model over parsed
manifests, not a second source of truth.

This workspace is internal to HoBo.
