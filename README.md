# HoBo

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="apps/site/public/worlds/photoplay2.webp">
    <img src="apps/site/public/worlds/scrapbook.webp" width="640" alt="Bo, HoBo’s soot-sprite mascot, carrying his bindle down the trail.">
  </picture>
</p>

**Bo carries his home in a bindle. Your app can travel the same way.** HoBo is a pre-release meta-cloud for developers and coding agents. Describe your app once. When prices change or a region no longer meets your policy, HoBo can plan a move using the same app definition.

- **[HoBo](#quickstart)** places an application on infrastructure that meets your cost, region, and reliability rules.
- **[HoBo CI](#hobo-ci)** finds a runner for a build. Use your machines, a runner provider, or GitHub-hosted capacity.
- **[HoBo CD](#hobo-cd)** promotes a release. Each environment pulls the same artifact and reports what actually arrived.

## Quickstart

Run a web service and its private API locally. Start with Git, Node.js 24 and pnpm 10.33.4. Installation configures repository Git hooks. The first run builds the CLI. [Toolchain setup](docs/development/mise.md)

```sh
git clone --recurse-submodules https://github.com/Hobo-Labs/HoBo.git
cd HoBo
pnpm install --frozen-lockfile
pnpm hobo dev --cwd examples/hello-bindle --serve
```

Open `http://127.0.0.1:4000/?name=HoBo` (use the printed port if it differs). The web service asks the private API for its greeting and returns **`howdy, HoBo`**. Try your name, then press **Ctrl-C** to stop.

<details>
<summary>Watch the local run</summary>

![Condensed terminal replay of starting hello-bindle and fetching its greeting](docs/assets/hello-bindle.gif)

[View the still frame](docs/assets/hello-bindle.png) · [Open the example](examples/hello-bindle/README.md)

</details>

## Why HoBo exists

A **Bindle** keeps application code independent of its destination. The web service declares its dependency on the API with `.dependsOn(a)`. HoBo supplies its address at runtime. A **Camp** is the deployment target. Its **Yard** supplies the infrastructure, whether that’s your machine or a cloud provider. WebAssembly Interface Types (WIT) describe the capabilities each component needs. Provider adapters expose cloud-specific options. [Read the Bindle](examples/hello-bindle/src/bindle.ts)

This example serves real HTTP locally. The default infrastructure path uses an in-memory Pulumi stand-in. Live provisioning needs credentials and varies by adapter. [Check live provider support](docs/reference/live-provider-matrix.md)

## HoBo CI

HoBo CI runs portable pipelines and connects existing GitHub Actions workflows to your fleet. Its scheduler accounts for runner capacity and reserves budget before assigning work. See runner selection in this repo’s [CI Fabric workflow](.github/workflows/hobo-ci.yml).

Preview the default runner order offline.

```sh
pnpm hobo ci route --machine self-hosted --github ubuntu-24.04
```

With no fleet or machine capacity supplied, the preview prints `Routed to ubuntu-24.04 (github).` It also explains why it passed over each earlier choice. To route live jobs, connect the repo through HoBo’s GitHub App and configure its runners. [Connect a repository](docs/ci/setup-guide.md) · [CI commands](apps/cli/CI.md) · [Scheduler and budgets](packages/ci/core/README.md)

## HoBo CD

HoBo CD records a build artifact’s digest and provenance as **Freight**, then promotes it through a pipeline of Camps. A promotion can require approval, a change window, and a successful health check. Rollback asks the Camp to converge on its previous version. Freight can come from HoBo CI, another CI system, or a registry.

Inspect the pipeline HoBo uses for its own container images. In the default local Station, `apply` records definitions in SQLite. Publishing an image is a separate promotion step.

```sh
pnpm hobo deploy pipeline apply --file deploy/release/train.delivery.ts
pnpm hobo deploy pipeline graph hobo-release-oci
```

`stable` lists `candidate` under `fromNodes`. The candidate publishes the image by digest. Stable verifies that same digest at the registry. [Read the release declaration](deploy/release/train.delivery.ts) · [CD commands](apps/cli/CD.md) · [Operator runbooks](docs/runbooks/cd/index.md)

## Repository map

[Applications and CLI](apps/) · [SDKs and providers](packages/) · [Runnable examples](examples/README.md) · [Documentation](docs/index.md)

<details>
<summary>Contributing to HoBo</summary>

### How to work in this repo

Run checks for the packages you change. The contributor guide also covers fetching, checking, and updating the pinned submodule. [Contributor guide](CONTRIBUTING.md)

### CI and gates

Run `pnpm run agent:check -- --staged` before opening a PR. CI Fabric verifies the merge group. [Runner operations](docs/ci/performance.md)

### AI agent workflow

Use the CLI or MCP tools to inspect the same event-sourced control plane. [Agent briefing](apps/site/public/llms.txt) · [Repo instructions](AGENTS.md) · [Agent tools](docs/development/agent-tooling.md)

### Documentation maintenance policy

When a command changes, rerun its example and update its result. [Writing guidelines](docs/index.md#writing-and-maintaining-docs)

</details>

[Get help](SUPPORT.md) · [Report a vulnerability](SECURITY.md) · [MIT license](LICENSE)
