# Control API PACT

Consumer: `@hobo/cli`.
Provider: `@hobo/ui-control-api` over `@hobo/management`.

Each contract is replayed against the real server by a test in `test/`.
`control-api.pact.json` is replayed by `control-api.pact.test.ts`, which starts a server on
a new HoBo home with one station for each interaction.
