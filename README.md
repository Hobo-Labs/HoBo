# HoBo

**Describe an application once; run it locally and work toward deploying it across clouds.** HoBo is a pre-release platform for developers and platform teams exploring portable applications, infrastructure, and operations.

The repository contains a TypeScript implementation, runnable examples, and operational documentation. Start with the local example below; provider integrations and production readiness vary by capability.

[Quickstart](#quickstart) · [How it works](#how-it-works) · [Examples](examples/README.md) · [Documentation](docs/index.md) · [Contributing](CONTRIBUTING.md)

> **Current scope:** This quickstart uses a source checkout; `npx hobo` refers to a different package. The default deployment lane uses an **in-memory** infrastructure stand-in and does not create cloud resources. Live provider paths require their own credentials and setup. See the [provider matrix](docs/reference/live-provider-matrix.md) for provider-specific status.

## Quickstart

Run the example's public web service and private API on your machine. You need Git, Node.js **22.6 or newer**, and pnpm **10.33.4** available on your PATH. The [mise setup guide](docs/dev-env/mise.md) explains how to install the pinned tools. Installation configures Git hooks, merge drivers, and local Git defaults unless `HOBO_SKIP_HOOKS=1` is set.

```sh
git clone --recurse-submodules https://github.com/Hobo-Labs/HoBo.git
cd HoBo
pnpm install --frozen-lockfile
pnpm hobo dev --cwd examples/hello-bindle --serve
```

The first run builds the CLI and its dependencies if needed. Once the terminal says it is listening, open **http://127.0.0.1:4000/?name=HoBo**. The page shows `howdy` and `howdy, HoBo`: the web service got its greeting from the private API. Leave the terminal running; press **Ctrl-C** to stop the server. The default port is 4000; use the URL printed by HoBo if it differs.

![Condensed terminal replay: start hello-bindle, then request its greeting from another terminal.](docs/assets/hello-bindle.gif)

The animation is a condensed replay of the local workflow. A [static image](docs/assets/hello-bindle.png) and the text commands above provide the same information. To check the response from another terminal:

```sh
curl -fsS 'http://127.0.0.1:4000/?name=HoBo' | grep greeting
```

The output contains `<p data-testid="greeting">howdy, HoBo</p>`. See the [example README](examples/hello-bindle/README.md) for its source and tests.

## Why HoBo exists

Application teams want a convenient deployment experience without giving up control over where and how their software runs. HoBo's goal is to express application intent separately from provider choices, while keeping provider-specific capabilities available when needed. Its local lane makes that model inspectable without cloud credentials; the broader portability story is still being built and verified.

## How it works

A **Bindle** describes an application and its resources. A **Camp** hosts it; a **Yard** supplies the provider-specific control scope. HoBo connects application code to runtime and provider adapters through portable interfaces. The hello example defines one Bindle with two Hono services: the web service calls the private API through injected service discovery.

```text
hello-bindle → local Yard → Camp → public web → private API
```

This is the local example's shape, not a claim that all providers behave identically. For terminology and interfaces, see the [glossary](docs/reference/glossary.md) and [SDK contracts](docs/reference/sdk-contracts.md).

## What to explore

- **Applications:** the [examples](examples/README.md) include local applications, a multi-cloud design, and test-driven demonstrations. Each example describes its own runnable scope.
- **Continuous integration:** [HoBo.CI](packages/ci/core/README.md) explores routing jobs across runner providers and budgets.
- **Continuous delivery:** [HoBo.CD](packages/cd/core/README.md) models promotion and reconciliation of immutable artifacts; its [operator guide](apps/cli/CD.md) describes the command surface.
- **Reference:** the [documentation hub](docs/index.md) links to CLI verbs, provider status, SDK contracts, and operator guides.

## Troubleshooting

- **Missing `external/ts-autocode`:** from an existing clone, run `pnpm run pins:fetch ts-autocode`, then `pnpm install --frozen-lockfile`. A source archive without the submodule is incomplete. `pnpm run pins:status` checks the pin, and `pnpm run pins:bump ts-autocode <ref>` moves it ([`tools/pins/siblings.json`](./tools/pins/siblings.json), ADR-0169).
- **Port already in use:** stop the process using port 4000 and retry; use the URL reported by the CLI.
- **The command exits after a probe:** pass `--serve` as shown above to keep the server running in a non-interactive terminal.
- **Setup or dependencies fail:** run `pnpm run doctor` for local diagnostics, and see [CONTRIBUTING.md](CONTRIBUTING.md) for the full development setup. The first install needs network access.

## Repository map

| Path | Purpose |
| --- | --- |
| [packages/](packages/) | HoBo libraries, CLI, runtimes, and provider adapters. |
| [examples/](examples/README.md) | Example applications and their run instructions. |
| [docs/](docs/index.md) | Reference material, operations, and documentation guidance. |
| [apps/](apps/) | The composed HoBo CLI and applications. |
| [apps/site/](apps/site/README.md) | Website and developer documentation source. |
| [scripts/](scripts/) | Development, validation, and release tooling. |

## How to work in this repo

Start with [CONTRIBUTING.md](CONTRIBUTING.md) for prerequisites, required checks, and pull request expectations. For this quickstart's example, run:

```sh
pnpm --filter @hobo/example-hello-bindle test
```

Use [AGENTS.md](AGENTS.md) for repository-specific engineering rules, and the [documentation hub](docs/index.md) to find the source of truth for a topic.

## Documentation maintenance policy

Update the closest documentation when behavior, commands, or configuration change. Keep the README focused on a verified first success and link to detailed owners. The [documentation checklist and writing principles](docs/index.md#writing-and-maintaining-docs) cover examples, links, visuals, and freshness.

## CI and gates

[HoBo CI Fabric](.github/workflows/hobo-ci.yml) defines push, pull-request, merge-queue, scheduled, and manual checks with runner routing. Workflow definitions describe intended checks; their presence alone does not prove that a particular run passed. See [CONTRIBUTING.md](CONTRIBUTING.md) for local checks and [CI operations](docs/maintenance/ci-performance.md) for runner details.

## AI agent workflow

Agents and contributors use the same source and documentation. Start with [AGENTS.md](AGENTS.md) for repository rules and [agent tooling](docs/agent-tooling.md) for setup and trust boundaries.

## Help and license

For questions and support, see [SUPPORT.md](SUPPORT.md). Report security vulnerabilities through [SECURITY.md](SECURITY.md); community expectations are in the [code of conduct](CODE_OF_CONDUCT.md). HoBo is distributed under the [MIT license](LICENSE).
