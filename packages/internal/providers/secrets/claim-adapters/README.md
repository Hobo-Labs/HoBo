# @hobo/secrets-claim-adapters

The `secrets.config-service/v1` capability: the config/secret store a HoBo
deployment chooses **when it runs**, provisions, and hands to its owner **by
claim**.
No human pre-setup, nothing in Vercel environment secrets, nothing in GitHub
secrets or variables.

## Offers, in HoBo's preference order

| # | Kind | Set up by | Owner's claim | Relay binding |
|---|---|---|---|---|
| 1 | `infisical-cloud-attach` | the owner (attach-only) | the owner's own `infisical login` | built |
| 2 | `infisical-self-hosted` | the self-hosted admin bootstrap through [`@hobo/secrets-infisical`](../infisical/README.md) | a sealed sign-in; finalize revokes HoBo | built |
| 3, 4 | `1password-attach`, `bitwarden-attach` | the owner | the owner's own account | never: a workload would need a stored token |

Each offer carries its cost, availability, source and the date its facts were
read (`DEFAULT_SECRET_STORE_OFFERS`). `selectSecretStore` is the routing seam:
hard gates (evidence gathered by the deploy, a workload that signs in without a
stored token, a relay runtime binding that is built), then preference. It returns the choice and every skip
with its reason.

## What is in here

- `offers.ts`: the offer kinds, claim mechanisms and defaults; `parseSecretStoreOffer`.
- `select.ts`: `parseSecretStoreEvidence`, `selectSecretStore`.
- `binding.ts`: `SecretStoreBinding`, the coordinates kept only in the
  owner's own secret store (`SECRET_STORE_BINDING_ENTRY`, never committed) and
  bundled by HoBo into a build at `BUNDLED_SECRET_STORE_BINDING_FILE`; parse,
  read and format.
- `claim.ts`: the claim bundle (`@hobo/claims`), one-time action sealing
  bound to the owner principal `hobo claim open` redeems with.
- `infisical.ts`: `relayStoreLayout`, `provisionSelfHostedInfisical`,
  `verifySelfHostedInfisicalClaim`, `attachInfisicalCloud`,
  `updateDeployIdentityTrust` (a connect re-run replaces the deploy
  identity's OIDC trust in place; it takes an `OwnedIdentity`). Provisioning grants the relay identity
  Viewer only in the relay project; the deploy identity and dedicated deploy
  reader are Viewer-only in the separate deploy-credential project.
- `github-oidc.ts`: `resolveGithubOidcSubject` reads from GitHub the OIDC
  subject a repository's tokens carry (`sub_claim_prefix`, or the immutable
  `repo:<owner>@<ownerId>/<repo>@<repoId>` form from its ids) and fails
  closed when GitHub does not say. `githubDeployTrust` and
  `githubDeployReaderTrust` use distinct protected-environment subjects and pin
  repository ids, environment, `ref`, top-level `workflow_ref` and called
  `job_workflow_ref`. The writer caller is `app-credentials.yml`; both
  implementations are `relay-deploy.yml`, and no other reusable caller is
  supported. Caller-selected audiences cannot cross the writer/reader boundary.
  Pinned by `contracts/pacts/github-oidc-subject.pact.json`.

The CLI is `hobo ci secret-store plan|provision` in `@hobo/cli`
([CI.md](../../../../../apps/cli/CI.md#choose-the-relays-secret-store-hobo-ci-secret-store));
agents drive it through the [`hobo-deploy`](../../../../../.claude/skills/hobo-deploy/SKILL.md)
skill.

## Bearer material

A claim URL, a sealed sign-in and HoBo's bootstrap token are bearer
credentials. They go only into an `OwnedOneTimeActionStore` (encrypted, bound to
the owner principal and audience, with an expiry; single-use for the
owner's action). The provisioning and finalize functions take a
`ClaimActionCustody`: an `OwnedOneTimeActionStore` with the owner's
`OwnerPrincipal` (`owner`), which only that principal can redeem. Nothing this package returns, throws, or puts in a bundle or
binding carries one; the tests assert it. The owner reveals their action with
`hobo claim open secret-store` in their own terminal.

A self-hosted setup that stops halfway continues when `provision` runs again
with the same `HOBO_HOME`. The generated password is sealed before the
bootstrap and HoBo's token right after it, both until finalize, and each
project, folder and identity is looked up before it is created. A project or
identity that has the right name but not HoBo's
[mark](../infisical/README.md#only-what-hobo-made-is-changed) stops the setup
with `ownership-unproven` and is left as it was. If the
bootstrap's own answer is lost, the token is gone: the error says to reset the
instance, which is still empty.

## Records and contracts

- [`data-models/claim_adapter.proto`](data-models/claim_adapter.proto)
  and [`.cue`](data-models/claim_adapter.cue), with valid and invalid
  binding fixtures (`#ClaimAdapter` is the binding): a URL with userinfo,
  one identity for both roles, one project for both, or an unknown kind is
  unrepresentable.
- [`contracts/pacts/secret-store-claim-plane.pact.json`](contracts/pacts/secret-store-claim-plane.pact.json):
  the hand-off to the claim plane (provision → open once → finalize verified
  through Infisical), verified by the real provisioning against a local
  Infisical stand-in. Infisical's admin API is pinned in
  `@hobo/secrets-infisical`'s `infisical-admin.pact.json`.

## Parse, don't validate

Offers, evidence and bindings cross one parser each (`parseSecretStoreOffer`,
`parseSecretStoreEvidence`, `parseSecretStoreBinding`) and become parsed
derived types (`ParsedSecretStoreOffer`, `ParsedSecretStoreEvidence`,
`ParsedSecretStoreBinding`, narrowings of the generated protobuf records with
the CUE constraints applied); routing, provisioning and the CLI accept only
those. A credential-shaped binding is unrepresentable past the parser.

## Event architecture

This package is a pure core plus provider calls; it appends nothing itself.
The claim bundle it returns is attached by the caller as an
`AttachClaimBundle` **command** to the claim coordinator **actor**, which
appends to the deployment's claim **event store** stream
(`claim:<deployment>`), where the `@hobo/claims` reducer emits
`ClaimItemStarted`, `OwnershipVerified` and the rest; the claim status view is
the **materialized view** (projection) `hobo claim status` reads, rebuilt by
replay; snapshots back its read store like any other claim bundle.

## Honest scope

Exercised against local stand-ins only: this package's tests make no request to
Infisical, Vercel or GitHub. The Yard placing Infisical on the compute fleet and
the Vercel deploy-token claim step are designed, not built.

```sh
pnpm --filter @hobo/secrets-claim-adapters run build
pnpm --filter @hobo/secrets-claim-adapters run test
```

## Test fixtures

`@hobo/secrets-claim-adapters/testing/stub-infisical` exports `startStubInfisical`, a local stand-in for a freshly installed self-hosted Infisical. It serves the admin bootstrap and the provisioning calls of `@hobo/adapter-infisical`'s admin client, in the shapes of that package's `infisical-admin` pact. It keeps state, refuses a deleted identity's token with 401, and answers only loopback requests through `guardLoopbackRequests`. `test/support/stub-infisical.ts` re-exports it for the CLI test that still imports it by relative path.

The package `typecheck` covers the TypeScript files under `test/` and `contracts/`.
