# HoBo test fixtures

Tests that load `examples/hello-bindle` require the Hono adapter's built output.
The `@hobo/cli#build` Turbo task builds `@hobo/bindles-hono` before HoBo so
the fixture can load it after a HoBo build.

`ts-bindle-loader.test.ts` covers the loader on a scaffolded project. The
hello-bindle manifest itself is pinned by the example's own
`examples/hello-bindle/test/bindle.test.ts`, so no CLI test imports the example
by path.

`cd-journal-provisioners.test.ts` runs two machines against one owner store
for each store that offers a create-only claim. The Bitwarden Secrets Manager
and 1Password stores are in-memory clients defined in that file, so they stay
when an adapter package replaces its own stand-in with its pact. The Infisical
case serves the adapter from `test/support/infisical-claim-store.ts`, an
in-process store of the v4 secrets the claim creates and reads (OIDC login, a
create that answers 400 when the secret exists, reads by name and the names
list). The claim's records carry the current time, so the
`@hobo/secrets-infisical` pact, which records exact request bodies, cannot
replay them.

`ci-relay-yard.test.ts` and the `fixtures/relay-yards/other-provider` Yard take
the relay's existing connections from the `@hobo/relay/deploy/connections`
entry, a declared dependency, never through a relative path into `apps/relay`.

`owner-store-session.test.ts` replaces the owner's session at every step of
every store operation and requires each one to refuse. `ci-serve.test.ts`,
`ci-app-create.test.ts`, `local-deployment-receipt.test.ts` and
`auth-md-state-concurrency.test.ts` keep their refusals in tables: add a row for
a new refusal rather than a test.
`ci-command.test.ts` reads relay origins from the project file and from the saved
link: a refused origin is a row in the saved-link table, because the project
loader refuses it first.

The PostgreSQL case in `cd-release-restore.test.ts` runs when
`HOBO_TEST_POSTGRES_URL` names a server on this machine, by loopback address or
by Unix socket (`postgresql://user@%2Fsocket%2Fdirectory/postgres`). It drops its
databases without `FORCE` first: `pool.end()` returns before its connections
close, and terminating them raises an error no test handles.

`cd-production-access.test.ts` opens the release host's operator access against
a real runtime and keeps each refused certificate, request, session and release
action in a table. `local-container-serve.test.ts` serves an approved project
from its snapshot and replaces only the Docker engine.

`fleet-command.contract.test.ts` runs every documented `hobo fleet` command
once per dependency it uses, with that dependency refusing, and requires the
command to report the refusal. A new command joins the check through its row in
the calls table. `fleet-runtime-device.test.ts` drives `hobo fleet connect
--forward` with a client that half-closes its connection after the request.
