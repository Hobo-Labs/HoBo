# GCP provider contracts

| Pact | Consumer → provider | Exercised by |
|---|---|---|
| `provider-gcp-resolvers.pact.json` | `HoboGcpResolvers` → `GoogleCloudRestApis` | `test/resolvers.test.ts` |

`provider-gcp-resolvers.pact.json` is a hand-authored pact. It records the
requests the resource resolvers send to Cloud Storage, Pub/Sub, Secret
Manager, Cloud Tasks, the Cloud SQL Admin API, Memorystore for Redis and
Cloud Run v2, and the answers those REST references document. Its metadata
lists the reference pages. Ids, the access token and the token-shaped text in
two error messages are synthetic. No provider has verified this pact, and it
is not captured traffic.

The resolver tests replay it through `pactBackedTransport` from
`@hobo/testing-core`. A `PactLifecycle` per test names which recorded
interaction answers each request in each state, for example an absent bucket
before its create and a versioned one after it. After every test the suite
asserts that no request went unmatched and that every request carried the
recorded path, headers and body. `test/support/pact-gcp.ts` holds the
loader and that check.

Three tests keep an inline answer because no documented API produces it: an
HTML maintenance page and a JSON array in place of a resource, and operation
names that cannot be polled (`op-redis-1` without its resource path, and
`../../admin`).
