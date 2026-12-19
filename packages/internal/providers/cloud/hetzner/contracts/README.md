# Hetzner provider contracts

| Pact | Consumer → provider | Exercised by |
|---|---|---|
| `provider-hetzner-api-resolvers.pact.json` | `HoboHetznerResolvers` → `HetznerApi` | `test/resolvers.test.ts` |
| `provider-hetzner-object-storage.pact.json` | `HoboHetznerResolvers` → `HetznerObjectStorage` | `test/resolvers.test.ts` |

Both are hand-authored pacts. No provider has verified these pacts, and they
are not captured traffic.

`provider-hetzner-api-resolvers.pact.json` records the bearer-token requests
the resource resolvers send and the answers the API references document:

- On `api.hetzner.cloud`: Cloud Servers, Load Balancers with their
  `change_algorithm` action, Volumes with their `resize` action, and the
  `invalid_input` error.
- On `api.hetzner.com`: Storage Boxes with their `change_type` action.

The Storage Box create body records the name, location and type. The test
checks the password separately, so the password is not in the pact.

`provider-hetzner-object-storage.pact.json` records the Signature Version 4
`HeadBucket`, `CreateBucket` and `DeleteBucket` requests, including the
`BucketNotEmpty` refusal.

The metadata of each pact lists its reference pages. Ids, the project token,
the access key and the token-shaped text in one error message are synthetic.

The resolver tests replay these pacts through `pactBackedTransport` from
`@hobo/testing-core`. A `PactLifecycle` per test names which recorded
interaction answers each request in each state. For example, a volume is
absent before its create, being created after it, and 50 GB after a resize.
After every test the suite asserts that no request went unmatched and that
every request carried the recorded path, headers and body.
`test/support/pact-hetzner.ts` holds the loaders and that check.

One test keeps an inline answer because no documented API produces it: an
exact name filter that matches two servers.
