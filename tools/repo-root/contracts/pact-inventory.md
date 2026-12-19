# PACT inventory

`@hobo/repo-root` is an in-process library: a test or script links it and calls
it in its own process, so it owns no service boundary. The one pact,
`pacts/repo-root-boundary.pact.json`, records that.

| Boundary | Consumer | Provider | Protocol | Pact file/test | Provider verification | Mock used | Status |
|---|---|---|---|---|---|---|---|
| repo-root-boundary | RepositoryTestSuite | RepoRootPackage | in-process | pacts/repo-root-boundary.pact.json | n/a | n/a | consumer_tested |
