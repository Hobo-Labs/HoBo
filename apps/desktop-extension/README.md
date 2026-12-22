# HoBo Claude Desktop extensions

Two [MCP Bundles](https://github.com/modelcontextprotocol/mcpb) (`.mcpb`) that
install HoBo's MCP server in the Claude desktop app, with no JSON to edit:

| Extension | Server | Settings |
| --- | --- | --- |
| `hobo-monitor` (HoBo Monitor) | `hobo-mcp --monitor <project>`: read-only `monitoring-health`, `monitoring-incidents` and `monitoring-releases` for one project. The HoBo app in Claude reads it as `host:hobo-monitor`. | **Project**: a folder picker. No credentials. |
| `hobo` (HoBo) | The full `hobo-mcp`. | **Credential source**: empty uses HoBo's owner secret-store session; `opensesame` takes provider credentials from OpenSesame. **OpenSesame store passphrase**: marked sensitive, so Claude keeps it in the system keychain and hands it to the server as `OPENSESAME_STORE_PASSWORD`, never to the model and never in a config file. |

The manifests live in `manifests/`. Each bundle holds `manifest.json`, the
single-file `bin/hobo-mcp.mjs`, the deploy fixtures under `fixtures/deploy/`
and, under `node_modules/`, the `typescript` package with its native compiler
for the platform that ran the build, which HoBo starts at run time. Build a
bundle on the platform that will install it. Claude's own Node runs the
server; the manifests ask for Node 22.5 or later, for `node:sqlite`.

## Build

```bash
pnpm run desktop-extension:build
```

It builds `@hobo/cli` and its dependencies, bundles `hobo-mcp` with
`bundleHoboMcp` from `scripts/agent/build-plugin.mts` (the same bundle as the
agent plugin), stamps each manifest with the agent plugin's release-train
version, and writes `dist/hobo.mcpb` and `dist/hobo-monitor.mcpb`.

`bundleHoboMcp` defines `HOBO_CI_RELEASE_BUILD` as `"1"`. Every module in a
single-file bundle shares the bundle's URL, so without it the HoBo CI entries
that start when they are the process's entry would start inside `hobo-mcp`.

## Install

Double-click a `.mcpb` file, or in the Claude desktop app open Settings,
Extensions, Advanced settings, Install Extension, and pick it. Claude asks for
the extension's settings. Install `hobo-monitor` for the HoBo app, and `hobo`
to deploy from Claude chat.

## Tests

```bash
pnpm exec vitest run scripts/test/build-desktop-extensions.test.ts
```

The test reads back the archive the packer writes, checks the stamped version,
the monitor's folder argument and that the passphrase is sensitive and unused
by default.
