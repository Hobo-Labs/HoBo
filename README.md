# HoBo <a href="apps/site/public/favicon.svg#gh-light-mode-only"><img src="apps/site/public/favicon.svg" width="50" alt="HoBo site mark"></a>

HoBo helps you choose where to run an app within your hosting budget. Describe the app once and name the providers it can use. When credits run out at one provider, the same app can move to another. Developers and coding agents can inspect the placement decision. HoBo is pre-release.

- **[HoBo](#quickstart)** resolves a deployment against your hosting budget.
- **[HoBo CI](#hobo-ci)** runs builds on your own fleet and explains when a job needs a hosted runner.
- **[HoBo CD](#hobo-cd)** promotes the same release artifact from candidate to stable and verifies its digest.

## Why HoBo exists

Suppose checkout can run on Vercel or Cloudflare. Its application definition (a **Bindle**) can stay the same when you move it. Each **Yard** supplies infrastructure from one provider. In the Examples workspace, list the eligible Yards in an **Environment Station**. [Station helper](examples/try-site/station.ts)

```ts
import { station } from "./station.js";

export default station({
  yards: [
    { providerId: "vercel" },
    { providerId: "cloudflare" },
  ],
});
```

The example runs checkout in both Yards and sends `GET /checkout` to one gateway. Its monthly estimates are **$8 for Vercel** and **$3 for Cloudflare**. The resolver discards unhealthy offers, subtracts credits, and selects a Yard whose net estimate fits the cap. When credits run out, the app and request URL stay the same.

<details>
<summary>Watch the Station resolve all three requests</summary>

![Terminal recording of a two-Yard Station routing checkout to Vercel, then Cloudflare, then refusing both under a lower cap](docs/assets/budget-routing.gif)

</details>

| Monthly cap | Vercel credits | Resolver decision | HTTP response |
| --- | --- | --- | --- |
| $5 | $8 | Vercel costs $0 net (`credits-preferred`) | `200 vercel` |
| $5 | $0 | Cloudflare costs $3 (`lowest-cost-within-budget`) | `200 cloudflare` |
| $2 | $0 | Both offers exceed the cap | `503 budget-exhausted` |

The recording adds reading pauses. The prices and credits are fixtures. HoBo’s `selectDualCloudBudgetTarget` makes the decision. The example gateway forwards the request on localhost and returns 503 if the resolver refuses both offers. Live provisioning depends on the adapter and its credentials. [Budget resolver](packages/providers/iac/alchemy/src/vercel/dual-cloud.ts) · [Gateway source](examples/try-site/budget-route.ts) · [Full-size recording](docs/assets/budget-routing.gif) · [Live provider support](docs/reference/live-provider-matrix.md)

## Quickstart

Run the budget-routing example with Git, Node.js 24 and pnpm 10.33.4. Installation sets up repository Git hooks. The first run builds the workspace packages used by the resolver. [Toolchain setup](docs/development/mise.md)

```sh
git clone --recurse-submodules https://github.com/Hobo-Labs/HoBo.git
cd HoBo
pnpm install --frozen-lockfile
pnpm --filter @hobo/example-try-site routing:demo
```

To try a different policy, remove the Cloudflare entry from `checkout.station.ts` and run the last command again. With one permitted Yard, the first request still reaches Vercel. Once its credits run out, the $5 cap leaves checkout without an eligible host. [Edit the Station declaration](examples/try-site/checkout.station.ts)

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
