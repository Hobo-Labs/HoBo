# `@hobo/bindles-hono` contracts

Pact fixtures for the Hono → HoBo fetch entrypoint boundary.
The provider is this adapter; consumers are bindles that use `honoEntrypoint`.

`test/entrypoint-pact.test.ts` sends each recorded request through
`honoEntrypoint(app)()` with a real Hono app and compares the status, headers and
body.
