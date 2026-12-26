# @hobo/secrets-1password

Optional `SecretsPort` adapter (kind `1password`) for
[1Password](https://1password.com), one of the three secrets managers a HoBo
deployment can be pointed at (ADR-0179 amendment "Secrets manager, not
Infisical": 1Password, Bitwarden Secrets Manager, Infisical). One Password item
per secret in one vault; the value in the item's built-in concealed
`password` field; `valueRef` is the item's `op://<vault>/<item>/password`.

## Secretless? No, for a workload

Checked 2026-11-12 against 1Password's developer docs: a workload signs in
with a **service-account token** (or a Connect server token). 1Password's
workload-identity integration ("brokered access", public preview, 1Password
Business) federates GitHub Actions and custom OIDC issuers, but still has the
workflow hold an **integration key** as a runtime secret, and does not list
Vercel. So HoBo does **not** use 1Password for the hosted relay's runtime reads:
the token would have to live in Vercel environment secrets or GitHub secrets,
which ADR-0179 forbids. It is used on the owner's side: the owner's own
desktop-app session (`DesktopAuth`) or the official Claude Code plugin, which
keeps secret values away from the model.

## How it is wired

The official SDK (`@1password/sdk`) is not a dependency. A composition that
has it passes `await createClient({ auth, integrationName, integrationVersion })`;
its `items` (`list`, `get`, `create`, `put`, `delete`) satisfies
`OnePasswordSdkClient` (`src/sdk-port.ts`). A client without `delete` gets a
port without `createOnly`. Tests pass a client whose every call is answered
by the pact (`test/support/pact-world.ts`): each call is sent to a
`pactBackedTransport` world as `POST /sdk/items.<call>`, a `PactLifecycle`
orders the recorded answers for create, update and racing claims, and each
test checks that every call matched a recorded interaction.

## Only HoBo's own items are changed

Every item HoBo creates carries the tag `hobo`. `put` finds an item by its
title, and replaces its value only if the item has that tag. Any other item is
left as it is and `put` throws `ownership-unproven`, naming the item. To hand
such an item to HoBo, add the tag `hobo` in 1Password; to keep it, rename it.
`proveWritable(names)` makes the same check for several items without changing
any, and names every item that lacks the tag.

## Create-only claims

1Password has no conditional create: two items can share a title. `createOnly`
emulates the claim: it creates the item, lists the vault again, and keeps the
earliest by `createdAt` (then id). A caller that finds an earlier item deletes
its own and reports `created: false`; reads and `put` use the same earliest
item. A title that repeats without a creation time on every item is refused
as `invalid-response`. If a losing caller stops before its delete, the extra
item stays in the vault but is never read.

## Gates

- **TypeScript**: `pnpm --filter @hobo/secrets-1password typecheck` checks the
  source, then the tests and contracts.
- **Protobuf + CUE**: [`data-models/adapter_1password.proto`](data-models/adapter_1password.proto)
  and [`.cue`](data-models/adapter_1password.cue) (closed: a binding cannot carry
  a token); fixtures in `data-models/fixtures/`; `pnpm run codegen`.
- **Parse, don't validate**: `parseOnePasswordBinding` makes the only
  `ParsedOnePasswordBinding`.
- **PACT**: [`contracts/`](contracts/README.md), the SDK boundary as recorded
  calls. Consumer-only: no stand-in or SDK verifies it.
- **Redaction**: `OnePasswordError` names an operation and a code, never the
  SDK's message (which may quote input) or a value.
