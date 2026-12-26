# @hobo/secrets-bitwarden

Optional `SecretsPort` adapter (kind `bitwarden`) for
[Bitwarden Secrets Manager](https://bitwarden.com/products/secrets-manager/),
one of the three secrets managers a HoBo deployment can be pointed at
(ADR-0179 amendment "Secrets manager, not Infisical"). One secret per key in
one project; `valueRef` is `bitwarden://<organization>/<project>/<secret id>`.

## Secretless? No, for a workload

Checked 2026-11-12 against Bitwarden's help center: machine accounts sign in
with an **access token** (expiry "Never" by default); no workload-identity or
OIDC federation is documented for machine accounts. So HoBo does **not** use
Bitwarden for the hosted relay's runtime reads (the token would have to live
in Vercel environment secrets or GitHub secrets, which ADR-0179 forbids). It
is used on the owner's side, with a machine-account token the owner holds in
their own shell (`bws`, `BWS_ACCESS_TOKEN`).

## How it is wired

The official SDK (`@bitwarden/sdk-napi`) is not a dependency. A composition
that has it builds `new BitwardenClient(settings)`, signs it in with
`client.auth().loginAccessToken(token)`, and passes it; `client.secrets()`
(`list`, `get`, `create`, `update`, `delete`) satisfies `BitwardenSdkClient`
(`src/sdk-port.ts`). Values stay in-process: no `bws` command line carries
them. Tests pass a client whose every call is answered by the pact
(`test/support/pact-world.ts`): each call is sent to a `pactBackedTransport`
world as `POST /sdk/secrets.<call>`, a `PactLifecycle` orders the recorded
answers for create, update and racing claims, and each test checks that every
call matched a recorded interaction.

## Only HoBo's own secrets are changed

Every secret HoBo creates has the line `managed-by=hobo` in its notes. `put`
finds a secret by its key in the bound project, and replaces its value only if
the notes have that line; the notes are kept. Any other secret is left as it
is and `put` throws `ownership-unproven`, naming the secret. To hand such a
secret to HoBo, add the line `managed-by=hobo` to its notes; to keep it,
rename it. `proveWritable(names)` makes the same check for several secrets
without changing any, and names every secret that lacks the line.

## Create-only claims

Secrets Manager has no conditional create: two `create` calls with one key
both succeed. `createOnly` emulates the claim: it creates the secret, lists
the key again, and keeps the earliest by `creationDate` (then id). A caller
that finds an earlier secret deletes its own and reports `created: false`;
reads and `put` use the same earliest secret. This relies on the server
listing a created secret to every later reader and on its creation timestamps
ordering the creates. If a losing caller stops before its delete, the extra
secret stays in the project but is never read.

`hobo cd up` relies on this claim before it creates a CD journal database:
`apps/cli/test/cd-journal-provisioners.test.ts` runs two machines against one
Secrets Manager store and checks that one database is made.

## Gates

- **TypeScript**: `pnpm --filter @hobo/secrets-bitwarden typecheck` checks the
  source, then the tests and contracts.
- **Protobuf + CUE**: [`data-models/adapter_bitwarden.proto`](data-models/adapter_bitwarden.proto)
  and [`.cue`](data-models/adapter_bitwarden.cue) (closed: a binding cannot
  carry a token; HTTPS API only); fixtures in `data-models/fixtures/`.
- **Parse, don't validate**: `parseBitwardenBinding` makes the only
  `ParsedBitwardenBinding`.
- **PACT**: [`contracts/`](contracts/README.md), the SDK boundary as recorded
  calls. Consumer-only: no stand-in or SDK verifies it.
- **Redaction**: `BitwardenError` names an operation and a code only.
