# HoBo documentation hub

This directory is the OKF bundle root for HoBo documentation. It holds user and operator documentation for behavior that exists in `packages/`. The root [`README.md`](../README.md) explains the project at a high level; this hub helps contributors find the right maintenance target.

## OKF bundle layout

This bundle follows Open Knowledge Format v0.1 conventions: `index.md` files provide directory listings, concept documents carry YAML frontmatter with a non-empty `type`, and repo knowledge lives under this `docs/` tree. Run `npm run docs:okf` to validate those structural rules.

## Canonical docs

| Area | Start here | Purpose |
|---|---|---|
| Reference | [`reference/glossary.md`](./reference/glossary.md) | Glossary, [SDK contracts](./reference/sdk-contracts.md), [package namespaces](./reference/package-namespaces.md), [live provider matrix](./reference/live-provider-matrix.md), and [resolver-component authoring](./reference/resolver-component-authoring.md). |
| CLI verbs | [`cli-verbs.md`](./cli-verbs.md) | The canonical `hobo` command verbs. |
| State machines | [`state-machines.md`](./state-machines.md) | Reviewed state-machine slices, executable checks, and bounded models. |
| Agent tooling | [`agent-tooling.md`](./agent-tooling.md) | Local agent-tooling setup, trust boundaries, data-egress notes, and maintenance expectations. |
| Dev environment | [`dev-env/mise.md`](./dev-env/mise.md) | Pinned toolchain provisioning with mise. |
| HoBo CI | [`ci/setup-guide.md`](./ci/setup-guide.md) | Connecting a repository, runner order, health monitoring, enrollment and errors. |
| Root test shards | [`ci/unit-test-shards.md`](./ci/unit-test-shards.md) | Maintaining Turbo inputs for root unit test shards. |
| Release | [`release/pipelines.md`](./release/pipelines.md) | Release pipelines and their pricing. |

## Operator directories

| Directory | Purpose |
|---|---|
| [`../src/draft/`](../src/draft/README.md) | Executable proof/contract packages. |
| [`runbooks/cd/`](./runbooks/cd/index.md) | HoBo.CD operator runbooks, assembled from each `@hobo/cd` module's Runbook section. |
| [`maintenance/fleet/`](./maintenance/fleet/index.md) | Fleet operator procedures and outage runbooks. |
| [`maintenance/ci-performance.md`](./maintenance/ci-performance.md) | Operating the self-hosted CI box. |

## Maintenance checklist

When docs change, verify:

- Relative links and anchors pass `npm run docs:links`.
- CLI examples use canonical verbs and pass `npm run docs:cli-lint`.
- OKF structure passes `npm run docs:okf`.
- Required community and maintenance docs pass `npm run docs:coverage`.
- Code/tooling changes include a nearby docs change and pass `npm run docs:freshness`.
