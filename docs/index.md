# HoBo documentation hub

This directory is the OKF bundle root for HoBo documentation. It holds user and operator documentation for behavior that exists in `packages/`. The root [`README.md`](../README.md) explains the project at a high level; this hub helps contributors find the right maintenance target.

## OKF bundle layout

This bundle follows Open Knowledge Format v0.1 conventions: `index.md` files provide directory listings, concept documents carry YAML frontmatter with a non-empty `type`, and repo knowledge lives under this `docs/` tree. Run `npm run docs:okf` to validate those structural rules.

## Layout

| Folder | Holds | Start here |
|---|---|---|
| [`reference/`](./reference/glossary.md) | Glossary, [SDK contracts](./reference/sdk-contracts.md), [package namespaces](./reference/package-namespaces.md), [live provider matrix](./reference/live-provider-matrix.md), [resolver-component authoring](./reference/resolver-component-authoring.md), [CLI verbs](./reference/cli-verbs.md), [state machines](./reference/state-machines.md) and the [provider pricing scorecard](./reference/provider-pricing-scorecard.md). | [`reference/glossary.md`](./reference/glossary.md) |
| [`development/`](./development/agent-tooling.md) | Contributor setup: [agent tooling](./development/agent-tooling.md) with its trust boundaries and data-egress notes, and the [mise toolchain](./development/mise.md). | [`development/agent-tooling.md`](./development/agent-tooling.md) |
| [`ci/`](./ci/setup-guide.md) | HoBo CI: connecting a repository, runner order, health monitoring, enrollment, errors, [root test shards](./ci/unit-test-shards.md) and [CI performance](./ci/performance.md). | [`ci/setup-guide.md`](./ci/setup-guide.md) |
| [`release/`](./release/pipelines.md) | Release pipelines, including the [`@hobo/economics-pricing` pipeline](./release/pipelines-pricing.md). | [`release/pipelines.md`](./release/pipelines.md) |
| [`runbooks/`](./runbooks/cd/index.md) | Operator runbooks: [HoBo.CD](./runbooks/cd/index.md), assembled from each `@hobo/cd-core` module's Runbook section, and [Fleet](./runbooks/fleet/index.md) procedures and outages. | [`runbooks/cd/index.md`](./runbooks/cd/index.md) |

## Writing and maintaining docs

The README is the front door for a new reader. Lead with what HoBo does, who it
helps, its current maturity, and a path to one observable result. State
prerequisites and side effects before commands; test copyable examples against
the implementation and show what success looks like. Separate local, simulated,
credential-gated, and production behavior. Avoid volatile counts or promises
that will drift; link to the owning reference, limitation, or package document.

Use short sections and task-oriented links so readers can find setup, examples,
troubleshooting, contribution, support, security, and license information.
Focused documents own details; update the closest owner when behavior changes.
Give images useful alt text and provide commands and results as text. A demo or
animation should show an actual workflow, be labeled if condensed, and have a
static or text equivalent; regenerate it when the workflow changes. Do not rely
on an image alone to convey instructions.

These practices draw on [GitHub's README guidance](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-readmes),
[GitHub's accessibility and image guidance](https://docs.github.com/en/contributing/style-guide-and-content-model/style-guide#images),
and patterns in the [Claude-BugHunter](https://github.com/elementalsouls/Claude-BugHunter),
[Superpowers](https://github.com/obra/superpowers), and
[CLI-Anything](https://github.com/HKUDS/CLI-Anything) project READMEs. These are
examples, not a requirement to imitate every layout or add motion.

When docs change, verify:

- Relative links and anchors pass `npm run docs:links`.
- CLI examples use canonical verbs and pass `npm run docs:cli-lint`.
- OKF structure passes `npm run docs:okf`.
- Required community and maintenance docs pass `npm run docs:coverage`.
- Code/tooling changes include a nearby docs change and pass `npm run docs:freshness`.
