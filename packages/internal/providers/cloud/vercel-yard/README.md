# @hobo/yard-vercel

Configure Vercel as a HoBo deployment target. Import `Yard`, supply its project or service deployment configuration, and register the returned object in your Station. The Yard holds the provider's Alchemy Layer and resource mappings. Its `Catalog` export projects the adapter’s inventory for coverage reports.

[Configured Vercel Yard](../../../../../apps/relay/deploy/yard.ts)

## Alchemy Vercel provider

`@hobo/yard-vercel/provider` is HoBo's own Alchemy provider for Vercel; Alchemy
publishes no Vercel provider package. Import `declareVercelServiceStack` and
`VercelCloudProviders` to deploy an artifact to a Vercel project and assign its
domain. The stack creates a project with Git linking disabled and returns the
project ID, deployment ID and URL. Credentials resolve through HoBo
`owner://` locators.


## Shared test fixtures

The provider and service-stack tests isolate the Alchemy home with `isolateAlchemyHome` from `@hobo/iac-alchemy/test-harness`, a declared dependency, so turbo builds it first and impact selection sees the edge.

The package `typecheck` covers every file under `test/`.
