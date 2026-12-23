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

`fleet-command.contract.test.ts` runs every documented `hobo fleet` command
once per dependency it uses, with that dependency refusing, and requires the
command to report the refusal. A new command joins the check through its row in
the calls table. `fleet-runtime-device.test.ts` drives `hobo fleet connect
--forward` with a client that half-closes its connection after the request.
`fleet-runtime.test.ts` replaces `process.stdin`, so it runs isolated: a file
that changes process-wide state is listed in `support/isolated-test-files.ts`.
