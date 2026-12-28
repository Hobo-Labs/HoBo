# Working in apps

Follow the [repository rules](../AGENTS.md). Read the owning app's README and
manifest before creating directories. Start with the app that runs, deploys,
or distributes the change.

## Choose the owner

| Directory | Put this here |
| --- | --- |
| [ci/](ci/README.md) | CI Bindle, provider connection, deployment lifecycle and `hobo-ci` entry point |
| [ci/platform/](ci/platform/README.md) | CI Station, runner capabilities, routing defaults and relay configuration |
| [relay/](relay/README.md) | The independently deployed CI relay service |
| [cd/](cd/README.md) | CD Bindle and deployment lifecycle |
| [cli/](cli/README.md) | Terminal entry point, command presentation and CLI reference |
| [mcp/](mcp/README.md) | MCP server and tool bindings to shared commands |
| [agent-plugin/](agent-plugin/README.md) | Portable agent plugin, launchers and bundled skills |
| [claude-app/](claude-app/README.md) | Claude operator dashboard and artifact integration |
| [desktop-extension/](desktop-extension/README.md) | Claude Desktop installation bundles for the MCP server |
| [site/](site/README.md) | Public website and published documentation |

## Keep the tree shallow

- Add a top-level directory only for an independently run, deployed or
  distributed app. Add its purpose to the table when introducing it.
- Keep features in the owner's `src/` and tests in its `test/`. Follow local
  conventions for contracts, data models and fixtures. Create directories
  only when they have content.
- Nest an app-specific project with its own build or tests under its owner.
  For example, `@hobo/ci-platform` lives in `apps/ci/platform/`. A package
  name with a hyphen does not imply a sibling directory.
- Put reusable logic in the appropriate workspace under `packages/`, provider
  adapters in `packages/internal/providers/`, repository automation in
  `scripts/` and sample projects in `examples/`. Keep scratch files, secrets
  and generated build output out of Git.

## Move or add a workspace

Use `git mv` for tracked moves. Register a nested package and its parent
explicitly in [pnpm-workspace.yaml](../pnpm-workspace.yaml) so repository
tools recognize both. Check the lockfile, relative imports, config paths,
CI filters, coverage and documentation links. Verify both packages with
`pnpm --filter @hobo/ci --filter @hobo/ci-platform list --depth -1` for CI,
then run the affected tests from the repository root.
