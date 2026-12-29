# Working in apps

Follow the [repository rules](../AGENTS.md). Read the owning app's README,
manifest and Bindle before editing. Each top-level directory owns one
independently run, deployed or distributed app. Add a row below when adding one.

## Required layout

Use the following folders under `apps/<app>/` whenever the app has the
corresponding responsibility. Create a nested workspace when a component
needs its own dependency boundary, build, tests or release. Otherwise keep
it a folder in the app's build. Omit optional roles the app does not have.

| Folder | Required contents |
| --- | --- |
| `core/` | Business rules, use cases, domain models and the ports they need. Test them without a live provider, environment variables or a terminal. |
| `config/` | Configuration as a service. Own option names, schemas, validation, safe defaults, secret references and the typed settings exposed to consumers. |
| `platform/` | Infrastructure for `hobo up`. Register the real provider adapters, Yards, Stations and backing services. Load validated configuration and bind those implementations to the ports used by core. |
| `cli/` | Command-line executables, argument handling, terminal output and exit codes. Invoke the configured application. |
| `mcp/` | Model Context Protocol resources and tools for the app. Keep transport and authorization in the shared host. |
| `acp/` | Agent Client Protocol session context and command bindings. Use the governed session adapter and respect its permission decisions. |
| `pwa/` | Progressive web app entry point, manifest, service worker, offline behavior, install flow and browser UI. |

Each top-level app owns both `mcp/` and `acp/`. Start with read-only
context for apps without commands. Use the same application operations and
validation for both protocols. Keep provider credentials and process launch
out of protocol declarations. Adding a binding grants no new permissions.
Test discovery and refusal of unsupported operations. Nested workspaces
share their parent app's bindings. Each app supplies `mcp/description.md`
and `acp/instructions.md` for the [offline context helper](../scripts/README.md#app-context-for-mcp-and-acp).
Run `node --test scripts/test/app-{context,layout}.test.ts` before review.

Keep the root Bindle provider-independent. Preserve paths used by HoBo's
project discovery, such as `src/bindle.ts` and `deploy/yard.ts`. Keep these
entry points small. A provider-specific executable may select the bindings
it needs from platform. Reusable adapters belong under
`packages/internal/providers/`. Core must never import platform, CLI, PWA, MCP, ACP,
vendor SDKs or provider implementations. CLI and PWA must share core logic.

The repository-wide [CLI](cli/README.md) is itself a CLI project. Keep its
published launchers in `src/bin/` and its implementation folders under
`src/` to preserve the installed command paths. The same source convention
applies inside nested workspaces such as `ci/cli`.
Keep generated types in their generator-owned paths. Keep tests, fixtures,
contracts and data models with their owning project.

## Configuration and deployment

- Follow Twelve-Factor configuration. Build once and supply independent
  per-deployment settings at runtime. Declare each setting's type, source,
  required status, validation and any safe default in `config/`.
- Platform supplies a config service or environment adapter. Validate the
  settings before serving requests and inject the typed result. Keep direct
  environment reads out of core and user interfaces. Do not branch on a
  hard-coded deployment name to select a bundle of settings.
- Use secret references and the approved runtime secret service. Never put
  credentials in source, build artifacts, browser payloads, logs or command
  arguments. Keep the app's existing production restrictions on secret
  sources. Report missing or invalid keys without their values.
- Use `hobo up` for deployment and `hobo doctor` for diagnosis. Keep resource
  declarations in the Bindle and provider selection in platform. Test the
  provider registration and the config contract separately from core.

## Choose the owner

| App | Responsibility |
| --- | --- |
| [ai/](ai/README.md) | AI gateway, model catalog, cost estimates and provider routing |
| [ci/](ci/README.md) | CI relay Bindle, owner preparation, [runner platform](ci/platform/README.md) and [CI CLI](ci/cli/README.md) |
| [relay/](relay/README.md) | Independently deployed CI relay and local CI command |
| [cd/](cd/README.md) | CD Bindle, deployment lifecycle and CD CLI |
| [cli/](cli/README.md) | HoBo terminal entry points and CLI reference |
| [mcp/](mcp/README.md) | MCP server and tool bindings to shared commands |
| [agent-plugin/](agent-plugin/README.md) | Portable agent plugin, launchers and bundled skills |
| [claude-app/](claude-app/README.md) | Claude operator dashboard and artifact integration |
| [desktop-extension/](desktop-extension/README.md) | Claude Desktop installation bundles for the MCP server |
| [site/](site/README.md) | Public website and published documentation |

## Moving code

Use `git mv` for tracked moves. Register nested workspaces and their parents
explicitly in [pnpm-workspace.yaml](../pnpm-workspace.yaml). Check the
lockfile, imports, TypeScript output, package exports, executable paths,
deployment discovery, release packaging, CI filters and documentation.
Verify the workspace list, build the affected packages and run their tests.
Exercise the installed command and the app's default project resolution.
Keep automation in `scripts/`, samples in `examples/` and generated build
output out of Git.

Run `node --test scripts/test/app-layout.test.ts scripts/test/app-context.test.ts`
to check app boundaries and protocol context. Declare new files read by these
checks with `readsLiveTree` so changes to an app select the matching tests in CI.
