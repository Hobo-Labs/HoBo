# Contracts

`fleet-authority.pact.json` holds the requests the authority client makes of the
authority's HTTP API. `test/client/client.pact.test.ts` replays it from the client
side, and `@hobo/fleet-authority` from the server side.

`ephemeral-assignment-replica.pact.json` holds what the cache replica of an
assignment exchanges. The suites under `test/assignment/` replay it.