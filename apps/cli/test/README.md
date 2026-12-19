# HoBo test fixtures

Tests that load `examples/hello-bindle` require the Hono adapter's built output.
The `@hobo/cli#build` Turbo task builds `@hobo/bindles-hono` before HoBo so
the fixture can load it after a HoBo build.

`cd-journal-provisioners.test.ts` runs two machines against one owner store
for each store that offers a create-only claim. The Bitwarden Secrets Manager
and 1Password stores are in-memory clients defined in that file, so they stay
when an adapter package replaces its own stand-in with its pact.
