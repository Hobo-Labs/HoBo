# Camp secrets transport contract

`pacts/secret-version.pact.json` is a hand-authored pact of AWS Secrets Manager `GetSecretValue`, written from the documented API. No provider has verified this pact. `test/secret-version-pact.test.ts` replays it through `pactBackedTransport`: the managed-secret adapter reads the current and a pinned version, and returns a denial for the documented `AccessDeniedException` and `ResourceNotFoundException` responses.
