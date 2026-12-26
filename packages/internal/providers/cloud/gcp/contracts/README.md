# GCP provider contracts

| Pact | Consumer → provider | Exercised by |
|---|---|---|
| `provider-gcp-resolvers.pact.json` | `HoboGcpResolvers` → `GoogleCloudRestApis` | `test/resolvers.test.ts`, `test/resolvers-edges.test.ts` |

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

The recorded creates carry the owner mark (label `hobo-owner`, Cloud SQL
`settings.userLabels`, Cloud Run annotation `hobo.dev/owner`) and the recorded
reads return it. Cloud Tasks queues have no field for one.
"topic orders was created by another writer" has no mark on purpose.
`test/resource-ownership.test.ts` uses the stateful fake in
`test/support/fake-gcp.ts` instead of this pact.

Three tests keep an inline answer because no documented API produces it: an
HTML maintenance page and a JSON array in place of a resource, and operation
names that cannot be polled (`op-redis-1` without its resource path, and
`../../admin`).

`test/resolvers-edges.test.ts` replays the interactions named for the
resource `thing`: Google's documented `401`, `403`, `404`, `409`, `500` and
`503` error bodies, operations still running or failed on quota, and one
bucket `PATCH` per setting. Pub/Sub's topic `PATCH` carries its update mask in
the body only, because `projects.topics.patch` maps the whole request to the
body. In that file an inline change rewrites only the body or status of a
recorded answer after the request has matched. It covers faults Google does
not document: an empty, HTML or array success body, an empty or non-JSON error
body, operation errors without a message, a service without an image, and
records that carry only their name.
