# HoBo documentation hub

This directory is the OKF bundle root for HoBo documentation. It holds user and operator documentation for behavior that exists in `packages/`. The root [`README.md`](../README.md) explains the project at a high level; this hub helps contributors find the right maintenance target.

## OKF bundle layout

This bundle follows Open Knowledge Format v0.1 conventions: `index.md` files provide directory listings, concept documents carry YAML frontmatter with a non-empty `type`, and repo knowledge lives under this `docs/` tree. Run `pnpm run docs:okf` to validate those structural rules.

## Layout

| Folder | Holds | Start here |
|---|---|---|
| [`reference/`](./reference/glossary.md) | Glossary, [SDK contracts](./reference/sdk-contracts.md), [package namespaces](./reference/package-namespaces.md), [live provider matrix](./reference/live-provider-matrix.md), [resolver-component authoring](./reference/resolver-component-authoring.md), [CLI verbs](./reference/cli-verbs.md), [state machines](./reference/state-machines.md) and the [provider pricing scorecard](./reference/provider-pricing-scorecard.md). | [`reference/glossary.md`](./reference/glossary.md) |
| [`development/`](./development/agent-tooling.md) | Contributor setup: [agent tooling](./development/agent-tooling.md) with its trust boundaries and data-egress notes, and the [mise toolchain](./development/mise.md). | [`development/agent-tooling.md`](./development/agent-tooling.md) |
| [`ci/`](./ci/setup-guide.md) | HoBo CI: connecting a repository, runner order, health monitoring, enrollment, errors, [root test shards](./ci/unit-test-shards.md) and [CI performance](./ci/performance.md). | [`ci/setup-guide.md`](./ci/setup-guide.md) |
| [`release/`](./release/pipelines.md) | Release pipelines, including the [`@hobo/economics-pricing` pipeline](./release/pipelines-pricing.md). | [`release/pipelines.md`](./release/pipelines.md) |
| [`runbooks/`](./runbooks/cd/index.md) | Operator runbooks: [HoBo.CD](./runbooks/cd/index.md), assembled from each `@hobo/cd-core` module's Runbook section, and [Fleet](./runbooks/fleet/index.md) procedures and outages. | [`runbooks/cd/index.md`](./runbooks/cd/index.md) |

## Writing and maintaining docs

Open the README with the infrastructure decision HoBo helps a reader make. Give
HoBo, HoBo CI, and HoBo CD distinct entry points. For each, pair a decision with
something a reader can inspect or run. For placement, show the Station’s Yards,
the budget policy, and the request destination when an input changes. Import configured Yard objects, show which primitive mapping the deployment uses, and send the request to the endpoint from its resolved outputs. Verify that a user-defined Yard follows the same path. Name
fixture prices, local effects, and the credentials required for live operation.

Place the site’s existing Bo artwork above the README title, at its owning path. Keep the introduction about the problem HoBo solves. A usage GIF
should record the shipped interface or executable example. Keep the inputs,
outcome, and reproduction command available as text, and let the reader choose
whether to play motion. Rerun the example when its behavior changes. State
prerequisites and side effects before copyable commands. Link to the owning
reference for current limitations. [GitHub’s README guidance](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-readmes) · [Accessible images](https://docs.github.com/en/contributing/style-guide-and-content-model/style-guide#images)

Keep setup, support and contribution links close to the task they serve. For
examples of this structure, see how Skills names its audience, formal-math links
each project to a result, and Pulumi puts working code beside its first claim.
[Ponytail’s before/after](https://github.com/DietrichGebert/ponytail#before--after) ·
[Skills setup](https://github.com/mattpocock/skills) ·
[formal-math project index](https://github.com/anthropics/formal-math) ·
[Pulumi’s infrastructure example](https://github.com/pulumi/pulumi) ·
[Dagger’s local workflow](https://github.com/dagger/dagger)

When docs change, verify:

- Relative links and anchors pass `pnpm run docs:links`.
- CLI examples use canonical verbs and pass `pnpm run docs:cli-lint`.
- OKF structure passes `pnpm run docs:okf`.
- Required community and maintenance docs pass `pnpm run docs:coverage`.
- Code/tooling changes include a nearby docs change and pass `pnpm run docs:freshness`.
