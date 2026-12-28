# Working in packages

Follow the [repository rules](../AGENTS.md). Check the nearest README, package
exports and existing consumers before choosing a home. Prefer an existing
module when the change shares its dependencies and release cycle.

## Choose a location

| Location | Responsibility |
| --- | --- |
| [core/](core/README.md) | Public provider-independent contracts and utilities |
| [sdk/](sdk/README.md) | Public Bindle authoring and application composition |
| [engine/](engine/README.md) | Public policy, offers and pricing APIs |
| [platform-sdk/](platform-sdk/README.md) | Public Station, provider and provisioning APIs |
| `internal/<family>/<member>/` | Shared implementations grouped by domain |
| `internal/providers/<family>/<member>/` | Adapters for specific services, hosts and integrations |

Keep the four public entry points focused on their documented APIs. A new
internal library belongs in its domain family. For example, shared runner
ordering lives in [internal/ci/core](internal/ci/core/README.md), while GitHub
Actions integration lives in [internal/providers/ci/gh-actions](internal/providers/ci/gh-actions/README.md).
The Station that combines those pieces belongs to the [CI app](../apps/ci/platform/README.md).

## Maintain the layout

- Keep implementation, tests, contracts and schemas in the owning package's
  `src/`, `test/`, `contracts/` and `data-models/` directories. Create a
  directory when it has content. Avoid duplicate folders named after package
  identifiers at the root of `packages/`.
- Put runnable or distributed products in [apps](../apps/AGENTS.md), sample
  projects in [examples](../examples/README.md), standalone developer tools
  in `tools/` and repository automation in [scripts](../scripts/README.md).
- For a move, use `git mv`. Check [workspace registration](../pnpm-workspace.yaml),
  lockfile links, imports, relative configuration, CI filters and docs. Verify
  the resolved path with `pnpm --filter <name> list --depth -1` and run the
  affected tests and `pnpm run lint:boundaries`.
- A directory left after a branch switch may contain only generated files.
  Check the Git tree and manifests before recreating a package or moving code.
