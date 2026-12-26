# @hobo/secrets-infisical

Optional `SecretsPort` adapter (kind `infisical`) for
[Infisical](https://infisical.com). It is the first binding of the hosted CI
relay's config service (ADR-0179, from PR #1887):
the relay reads its configuration and secrets from one Infisical folder, signing
in with the Vercel OIDC token it already has, so it keeps no secret to fetch its
secrets.

Not a default dependency of `@hobo/identity-core`; `@hobo/relay` and `@hobo/cli`
take it explicitly.

## What it does

- **Sign-in** (`InfisicalAuth`):
  - `oidcAuth({ identityId, jwt })`: OIDC Auth with any JWT source. The relay
    passes `getVercelOidcToken()`; CI passes `githubActionsJwtSource()` (reads
    `ACTIONS_ID_TOKEN_REQUEST_URL` / `ACTIONS_ID_TOKEN_REQUEST_TOKEN`; the job
    needs `permissions: id-token: write`); tests pass a function.
  - `ownerAuthFromEnv(env)`: an owner's own machine. `INFISICAL_TOKEN` (an access
    token the Infisical CLI issued), or `INFISICAL_UNIVERSAL_AUTH_CLIENT_ID` +
    `INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET`, read at run time.
- **Client** (`createInfisicalClient`): one login, the access token cached in
  memory until a tenth of its lifetime (at most a minute) before `expiresIn`,
  one fresh login after a 401 on reads, bounded read retries with exponential
  backoff on 429 (honouring `Retry-After`), 5xx and transport failures, a 1 MiB
  answer cap, no redirects, and a 10 s timeout per request. Secret writes are
  sent once; an ambiguous response or transport failure reports
  `write-uncertain` so callers can reconcile before retrying.
  `putSecret` creates the entry with HoBo's mark. When Infisical answers 400
  or 409, it describes the entry without asking for its value and updates it
  only if the mark is there; see
  [Only what HoBo made is changed](#only-what-hobo-made-is-changed).
  `createSecret` issues a create request and returns `undefined` for HTTP 400
  or 409, which can have causes other than an existing key. Do not use it as
  an atomic claim unless the backend's uniqueness guarantee is independently
  verified.
- **Port** (`createInfisicalSecretsPort`): `access` / `accessVersion` read,
  `put` creates, or updates what HoBo made (used only by `hobo ci`, the deploy workflow and
  the `hobo-mcp` secret capture; the relay's identity is read-only),
  `listVersions` returns the current version. `createOnly` creates the key
  and, when Infisical refuses with 400 or 409, reads it: an existing key is
  `created: false`, a missing one rethrows the refusal. Infisical rejects a
  second shared secret with the same key in a folder through a unique index
  (added to Infisical's schema in 2026-06), so of two concurrent creates one
  fails. After a create, the port lists the folder and reports
  `write-uncertain` if the key appears more than once, which a server without
  that index can produce.
- **Sessions**: `signIn()` logs in now and says when the token expires;
  `revoke()` ends a token the client obtained by logging in (never one its
  owner supplied) and forgets it only after Infisical's documented 200, so a
  failed revoke throws, keeps the token and sends the request again on the
  next call. `signOut()` sends the same revoke and returns
  `{ signedOut: false, error }` instead of throwing; no call forgets a token
  without that 200 (`test/revoke-retry.model.test.ts` checks every sequence of
  up to three unconfirmed answers, 401, 403, 404, 429, 500, 503, a network
  error or a timeout, through both calls, injected in front of
  `contracts/pacts/infisical-api.pact.json`, which answers the Universal Auth
  login and the confirming revoke through `pactBackedTransport`);
  `forBinding(binding)` binds the same sign-in to another
  project or folder on the same origin. The `hobo-mcp` secret capture uses all
  three for its one-use writer session: a Universal Auth client secret with
  `numUsesLimit: 1` spent by one login, writes to the relay's folder and the
  deploy project on that login, then a revoke.
  `valueRef` is the entry's `infisical://` SecretRef.
- **Plan observation** (`createInfisicalPlanObserver`): an enrolled OIDC
  identity from `oidcAuth` reads its project and organization plan after the
  host revalidates the exact lease and reserves and claims each request. The
  project response must name the enrolled organization. The host independently
  verifies that organization's root, because Infisical returns the caller's
  root-org plan. Each observation ends with a funded revoke of its access
  token; when that revoke is not confirmed the observation rejects, the token
  is kept, and the next observation reuses it and revokes it again.
  The returned limits are provider reports with freshness unverified: Infisical
  may serve a cached or fallback plan without identifying it. This observation
  does not establish available shared-IP capacity, pricing, final usage, or
  deployment readiness. The request and response shapes follow Infisical's
  [project](https://github.com/Infisical/infisical/blob/8218dcf23cb99b8a1a55b732879996c4b3092b8a/backend/src/server/routes/v1/project-router.ts)
  and [plan](https://github.com/Infisical/infisical/blob/8218dcf23cb99b8a1a55b732879996c4b3092b8a/backend/src/ee/routes/v1/license-router.ts)
  routes.
- **References**: `infisicalSecretRef(binding, key)` and
  `parseInfisicalSecretRef(ref)` map to the `infisical` scheme of
  [`@hobo/manifest-bindings`](../../../manifest/bindings/src/secret-ref.ts):
  `infisical://<projectId>/<environment>/<folder>/…/<KEY>`.

## Endpoints used

| Call | Endpoint | Reference |
|---|---|---|
| OIDC login | `POST /api/v1/auth/oidc-auth/login` `{identityId, jwt}` → `{accessToken, expiresIn, accessTokenMaxTTL, tokenType}` | <https://infisical.com/docs/api-reference/endpoints/oidc-auth/login> |
| Universal Auth login | `POST /api/v1/auth/universal-auth/login` `{clientId, clientSecret}` | <https://infisical.com/docs/api-reference/endpoints/universal-auth/login> |
| List a folder | `GET /api/v4/secrets?projectId&environment&secretPath&viewSecretValue&recursive=false&expandSecretReferences=false&includeImports=false` | <https://infisical.com/docs/api-reference/endpoints/secrets/list> |
| Read one | `GET /api/v4/secrets/{secretName}?projectId&environment&secretPath&type=shared[&version]` | <https://infisical.com/docs/api-reference/endpoints/secrets/read> |
| Read a project identity's assigned roles | `GET /api/v1/projects/{projectId}/memberships/identities`, then select exactly one matching membership | <https://infisical.com/docs/api-reference/endpoints/project-identities-membership/list-identity-memberships> |
| Whether HoBo made an entry | `GET /api/v4/secrets/{secretName}?…&viewSecretValue=false` → `secretMetadata` | <https://infisical.com/docs/api-reference/endpoints/secrets/read> |
| Create, with the mark | `POST /api/v4/secrets/{secretName}` `{…, secretMetadata}` | <https://infisical.com/docs/api-reference/endpoints/secrets/create> |
| Update, leaving the metadata as it is | `PATCH /api/v4/secrets/{secretName}` | <https://infisical.com/docs/api-reference/endpoints/secrets/update> |
| Revoke an access token this client obtained | `POST /api/v1/auth/token/revoke` `{accessToken}` (no Authorization header) | <https://infisical.com/docs/api-reference/endpoints/universal-auth/revoke-access-token> |

Agent Vault (`src/agent-vault.ts`, `client.agentVault()`), for the proxy
HoBo runs for the owner's verbs; from Infisical's OpenAPI document
(<https://app.infisical.com/api/docs/json>, read 2026-11-23). Every call but
the session's own service listing uses the owner's access token; no answer
carries a credential value, and errors carry codes, never ids or tokens:

| Call | Endpoint |
|---|---|
| Agent Vault projects | `GET /api/v1/projects?type=agent-vault&limit=100&offset` |
| A project's services (name, type, host pattern) | `GET /api/v1/agent-vault/services?projectId&limit=100&offset` |
| A project's proxies | `GET /api/v1/agent-vault/proxies?projectId&limit=100&offset` |
| Register a proxy (`service-hosts` traffic policy, 10 s poll) | `POST /api/v1/agent-vault/proxies` → `{proxy, proxyToken}` |
| Rotate its token (earlier tokens stop, the CA changes) | `POST /api/v1/agent-vault/proxies/{proxyId}/token-auth/proxy-token` → `{proxy, proxyToken}` |
| Its certificate authority | `GET /api/v1/agent-vault/proxies/{proxyId}/ca` → `{ca: {certificate, fingerprint}}` |
| Start a session for named services | `POST /api/v1/agent-vault/sessions` `{projectId, services, ttl, label}` → `{session: {id, token, expiresAt}}` (never retried) |
| What the session's services need (session token) | `GET /api/v1/agent-vault/session/services` → hosts, `credential {type, header, addedByProxy}`, placeholders |
| End a session | `POST /api/v1/agent-vault/sessions/{sessionId}/revoke` |

Provisioning a store HoBo created or was handed (`src/admin.ts`, ADR-0179
amendment "Secret store chosen at deploy, provisioned by claim"), from
Infisical's OpenAPI document (<https://app.infisical.com/api/docs/json>, read
2026-11-12) and the
[automated bootstrapping guide](https://infisical.com/docs/self-hosting/guides/automated-bootstrapping):

| Call | Endpoint |
|---|---|
| Bootstrap a fresh self-hosted instance (once) | `POST /api/v1/admin/bootstrap` `{email, password, organization}` → admin user, organization, instance-admin identity with its Token Auth token |
| Create a project | `POST /api/v1/projects` `{projectName, slug, type: "secret-manager", shouldCreateDefaultEnvs: true, projectDescription: "managed-by=hobo"}` |
| Find a Secrets Management project by its slug | `GET /api/v1/projects/slug/{slug}` (404 = none) |
| Create a folder | `POST /api/v1/folders` `{workspaceId, environment, name, path}` |
| Whether a folder exists | `GET /api/v2/folders?projectId&environment&path` |
| Create a project identity with its role | `POST /api/v1/projects/{projectId}/identities` `{name, roles: [{role}], metadata}` |
| Whether HoBo made a project identity | `GET /api/v1/projects/{projectId}/identities/{identityId}` → `metadata` |
| Whether HoBo made an organization identity | `GET /api/v1/identities/{identityId}` → `metadata` |
| Trust a workload issuer | `POST /api/v1/auth/oidc-auth/identities/{identityId}` |
| Replace that trust (repair) | `PATCH /api/v1/auth/oidc-auth/identities/{identityId}` |
| Delete an identity / probe a token | `DELETE` / `GET /api/v1/identities/{identityId}` (401 = the token is dead) |

`bootstrapInfisicalInstance` and `createInfisicalAdmin` make mutating calls
once, never retried (a create that timed out may have happened). Infisical
Cloud has no bootstrap and no agent or delegated way to create an
organization or an identity, so on Cloud only the calls after the bootstrap
apply, with the owner's own token. The boundary is pinned by
[`contracts/pacts/infisical-admin.pact.json`](contracts/pacts/infisical-admin.pact.json)
(consumer only: no stand-in serves the admin API).

Reads ask for literal values (`expandSecretReferences=false`) from the bound
folder only, so the relay reads exactly what was written there. A write that a
secret-protection policy turns into an approval request is reported as
`approval-required`, not as success.

## Only what HoBo made is changed

A name proves nothing: the owner may already have a secret, identity or
project with the name HoBo uses. HoBo writes a mark in the call that creates
each of them and changes something it found by name only when it carries it:

| Thing | Mark |
|---|---|
| Secret | metadata `managed-by` = `hobo` |
| Machine identity | metadata `managed-by` = `hobo` |
| Project | `managed-by=hobo` in the description |

Anything else fails with the code `ownership-unproven` and stays as it was.
The message names what was found; `proveWritable(names)` checks several secrets
without changing any and names every one that lacks the mark. To hand it over to HoBo, add the mark in
Infisical; otherwise rename it, or pass the identity's or project's id where a
command takes one. `attachOidcAuth`, `updateOidcAuth` and `deleteIdentity`
take an `OwnedIdentity`, which only creating an identity, finding it with its
mark, or `recordedIdentity(id)` gives. Use `recordedIdentity` for an id HoBo
recorded or the owner passed, never for one found by name.

Creating a secret needs the `create` action on `secrets`. Overwriting one
also needs `edit` and `describeSecret` (Describe Secret), because HoBo reads
the entry's metadata first; it never asks for the value, so `readValue` stays
off. See Infisical's
[project permissions](https://infisical.com/docs/internals/permissions/project-permissions).
A project that requires encrypted secret metadata refuses the plain-text mark,
so HoBo reports its creates as `rejected`.

## Configuration (not secrets)

| Name | Meaning | Default |
|---|---|---|
| `INFISICAL_SITE_URL` | Infisical origin | `https://app.infisical.com` |
| `INFISICAL_IDENTITY_ID` | The machine identity to sign in as (OIDC) | required for OIDC |
| `INFISICAL_PROJECT_ID` | Project id | required |
| `INFISICAL_ENVIRONMENT` | Environment slug, e.g. `prod` | required |
| `INFISICAL_SECRET_PATH` | Folder, e.g. `/hobo-ci-relay` | `/` |

## Redaction

`InfisicalError` names the operation, a code, and the HTTP status. Provider
response fields, including `reqId`, are omitted because they may echo input.
The adapter logs nothing. Tests assert that an error raised while the server
echoes a token, JWT, or value contains none of them.

## Gates

- **TypeScript**: `pnpm --filter @hobo/secrets-infisical typecheck` checks
  the source, then the tests and contracts.
- **Protobuf**: [`data-models/adapter_infisical.proto`](data-models/adapter_infisical.proto),
  generated into `src/_generated/` by `pnpm run codegen`; Infisical's JSON is
  read into the generated records with `fromJson`.
- **CUE**: [`data-models/adapter_infisical.cue`](data-models/adapter_infisical.cue)
  constrains every record; `pnpm run codegen` vets the binding fixtures in
  `data-models/fixtures/`, and `test/binding.test.ts` checks the TypeScript
  parser accepts and refuses the same fixtures (parse, don't validate: the
  parsed derived types `ParsedInfisicalBinding`, `InfisicalSecretKey`,
  `InfisicalIdentityId` exist only after the parser).
- **PACT**: [`contracts/`](contracts/README.md): the consumer contract drives the
  client against the pact's mock over HTTP. The client, SecretsPort, Agent
  Vault and plan-observer unit tests replay the pacts in process through
  `pactBackedTransport` from `@hobo/testing-core` (`test/support/pact-world.ts`):
  each test fails when a request is one no interaction records
  (`countUnmatched`, `fidelityViolations`), `test/openapi-conformance.test.ts`
  fails when an interaction is not one Infisical's pinned OpenAPI document
  (`contracts/openapi/infisical.openapi.json`) describes, a state lifecycle picks which
  recorded answer a stateful sequence gets (an expired token, a created
  secret, a spent one-use client secret), and `chaosTransport` injects the
  transport faults. No stand-in serves the API, and no provider verification
  runs: the pacts are hand-authored from Infisical's reference.

No test contacts Infisical. The owner's one-time setup is in
[`apps/relay/CONFIG-SERVICE.md`](../../../../../apps/relay/CONFIG-SERVICE.md).

## Alchemy stacks

`@hobo/secrets-infisical/alchemy` builds an Alchemy stack's secrets list from
Infisical: `createHoboInfisicalSecrets({ project, path })` returns
`Secrets.ProcessEnv({ disabled: true })` followed by `Infisical.Secrets`.
`mapStageToInfisicalEnvironment` maps `prod`/`production` to `prod`,
`staging`/`stage` to `staging` and other stages to `dev`; `stageEnvironmentMap`
overrides individual stages. The package root does not load Alchemy.
