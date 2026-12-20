# PACT inventory

`@hobo/model-check` is an in-process library: a test or script links it and calls
it in its own process, so it owns no service boundary. The one pact,
`pacts/model-check-boundary.pact.json`, records that.

| Boundary | Consumer | Provider | Protocol | Pact file/test | Provider verification | Mock used | Status |
|---|---|---|---|---|---|---|---|
| model-check-boundary | RepositoryTestSuite | ModelCheckPackage | in-process | pacts/model-check-boundary.pact.json | n/a | n/a | consumer_tested |
