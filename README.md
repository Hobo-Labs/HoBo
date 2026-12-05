<p align="center">
  <img src="apps/site/public/worlds/bo-paper-trail.webp" width="640" alt="Bo, HoBo’s soot-sprite mascot, carrying his bindle down the trail.">
</p>

# HoBo

Run the same app on more than one host and route requests to the deployment your budget allows. When a credit runs out, HoBo can switch the upstream behind the same URL. HoBo is pre-release.

- **[HoBo](#quickstart)** maps application primitives to the infrastructure your providers offer.
- **[HoBo CI](#hobo-ci)** runs builds on your fleet and explains when a job needs a hosted runner.
- **[HoBo CD](#hobo-cd)** promotes a release from candidate to stable and verifies the artifact’s digest.

## Quickstart

Checkout has one route, `/checkout`, and two eligible deployments. A **Yard** supplies the provider’s mappings from HoBo primitives to Alchemy resources. A **Station** takes the configured Yard objects. This is the complete [checkout Station](examples/try-site/checkout.station.ts).

```ts
import { defineStation } from "@hobo/stations/yard";
import { awsCheckout } from "./checkout/aws-yard.js";
import { cloudflareCheckout } from "./checkout/cloudflare-yard.js";

export default defineStation("checkout", {
  yards: [awsCheckout, cloudflareCheckout],
});
```

The [AWS configuration](examples/try-site/checkout/aws-yard.ts) imports `Yard` from `@hobo/yard-aws` and maps checkout’s HTTP primitive to Lambda. The [Cloudflare configuration](examples/try-site/checkout/cloudflare-yard.ts) uses `@hobo/yard-cloudflare` to map it to a Worker. Each supplies its Alchemy provider layer. After deployment, the Stack returns the resolved URL for each endpoint. HoBo routes to those URLs. [How Alchemy composes providers](https://alchemy.run/infrastructure-as-code/stack)

Run the example from a checkout with Git, Node.js 24, pnpm 10.33.4, and Docker running. The first run builds the packages and downloads local emulator images. The example uses Alchemy’s local providers. Installation configures the repository’s Git hooks. [Toolchain setup](docs/development/mise.md) · [Alchemy local development](https://alchemy.run/environments/local-development)

```sh
git clone --recurse-submodules https://github.com/Hobo-Labs/HoBo.git
cd HoBo
pnpm install --frozen-lockfile
pnpm --filter @hobo/example-try-site routing:demo
```

The gateway probes each deployment with `HEAD /checkout`. With both marked `ready`, expiring the AWS credit sends the same `GET /checkout` to Cloudflare. An `unavailable` endpoint is ineligible even when credits cover its cost. These monthly prices and credits are example inputs.

| Monthly cap | AWS credit | Routing decision | HTTP response |
| --- | --- | --- | --- |
| $5 | $8 | AWS costs $0 net (`credits-preferred`) | `200 Hello from AWS Lambda!` |
| $5 | $0 | Cloudflare costs $3 (`lowest-cost-within-budget`) | `200 Hello from Cloudflare Workers!` |
| $2 | $0 | Both offers exceed the cap | `503 budget-exhausted` |

These are the upstream URLs and bodies from the recording. Hostnames and ports can change between runs.

```text
Upstream https://6ue7rrlf141nj7lw.001.lambda-web.us-east-1.localhost:4566/checkout
GET /checkout -> 200 Hello from AWS Lambda!
Upstream http://localhost:1337/checkout
GET /checkout -> 200 Hello from Cloudflare Workers!
```

<details>
<summary>Watch the same checkout URL route to both deployments</summary>

![Terminal recording of the Station importing two Yards, showing both deployments’ URLs, both HTTP greetings and the budget refusal](docs/assets/budget-routing.gif)

</details>

Remove the Cloudflare Yard and rerun. AWS still serves the first request. After its credits expire, the $5 cap now returns 503.

To add your own Yard, use `configureYard` from `@hobo/iac-alchemy/yard` in your provider module. Export the configured object and import it into the Station. The [team Yard example](examples/try-site/test/fixtures/team-yard.ts) does this with a custom Alchemy resource. Its [routing test](examples/try-site/test/budget-route.test.ts) reads the URL from the applied Stack, verifies the service’s greeting, and checks that an over-budget request returns 503 without forwarding.

[Budget selector](packages/economics/backend-routing/src/budget-target.ts) · [Gateway source](examples/try-site/budget-route.ts) · [Deployment instructions](examples/try-site/README.md#route-checkout-by-budget)

## Why HoBo exists

A free credit changes what it costs to serve the next month. Switching hosts by hand can also mean changing the application, its build and the URL clients use. In HoBo, the Bindle expresses what the app needs, a Yard maps those needs to a provider, and the Station sets the eligible pool. The budget policy can change the destination while clients keep calling the same route.

## HoBo CI

HoBo CI runs portable pipelines and connects existing GitHub Actions workflows to your fleet. Its scheduler accounts for runner capacity and reserves budget before assigning work. See runner selection in this repo’s [CI Fabric workflow](.github/workflows/hobo-ci.yml).

Preview the default runner order offline.

```sh
pnpm hobo ci route --machine self-hosted --github ubuntu-24.04
```

With no fleet or machine capacity supplied, the preview prints `Routed to ubuntu-24.04 (github).` It also explains why it passed over each earlier choice. To route live jobs, connect the repo through HoBo’s GitHub App and configure its runners. [Connect a repository](docs/ci/setup-guide.md) · [CI commands](apps/cli/CI.md) · [Scheduler and budgets](packages/ci/core/README.md)

## HoBo CD

HoBo CD records a build artifact’s digest and provenance as **Freight**, then promotes it through a pipeline of Camps. A promotion can require approval, a change window, and a successful health check. Rollback asks the Camp to converge on its previous version. Freight can come from HoBo CI, another CI system, or a registry.

Inspect the pipeline HoBo uses for its own container images. In the default local Station, `apply` records definitions in SQLite. Image publication requires a promotion.

```sh
pnpm hobo deploy pipeline apply --file deploy/release/train.delivery.ts
pnpm hobo deploy pipeline graph hobo-release-oci
```

`stable` lists `candidate` under `fromNodes`. Candidate publishes by digest. Stable verifies that same digest at the registry. [Read the release declaration](deploy/release/train.delivery.ts) · [CD commands](apps/cli/CD.md) · [Operator runbooks](docs/runbooks/cd/index.md)

## Repository map

[Applications and CLI](apps/) · [SDKs and providers](packages/) · [Runnable examples](examples/README.md) · [Documentation](docs/index.md)

<details>
<summary>Contributing to HoBo</summary>

### How to work in this repo

Check the submodule with `pnpm pins:status`, restore it with `pnpm pins:fetch ts-autocode`, or update its pin with `pnpm pins:bump ts-autocode <ref>`. [Contributor guide](CONTRIBUTING.md)

### CI and gates

Run `pnpm run agent:check -- --staged` before opening a PR. CI Fabric verifies the merge group. [Runner operations](docs/ci/performance.md)

### AI agent workflow

Use the CLI or MCP tools to inspect the same event-sourced control plane. [Agent briefing](apps/site/public/llms.txt) · [Repo instructions](AGENTS.md) · [Agent tools](docs/development/agent-tooling.md)

### Documentation maintenance policy

When a command changes, rerun its example and update its result. [Writing guidelines](docs/index.md#writing-and-maintaining-docs)

</details>

[Get help](SUPPORT.md) · [Report a vulnerability](SECURITY.md) · [MIT license](LICENSE)
