# @hobo/claude-app

HoBo's operator dashboard as a Claude app: an artifact page that a person can
install from the Claude desktop app. It reads HoBo through the artifact
runtime's `mcp` capability. Nothing here holds a credential: every call runs
with the viewer's own connector or local server.

## Where the data comes from

Each widget watches one HoBo observation tool, such as `monitoring-health`,
with `watchTool`. `watchObservation` tries the local `hobo` MCP server
(`host:hobo`) first. When that answers `server_not_connected`, it watches the
hosted `HoBo CI` connector instead. Every answer is parsed with
`parseObservationPage` from `@hobo/mcp/observations`, so the page accepts only
what the observation CUE allows.

Each widget reports a `SourceStatus`, defined in
`data-models/source_status.cue`:

| State | Meaning |
| --- | --- |
| `connecting` | Watching a server, no answer yet. |
| `live` | Showing the server's latest page. `storedAtMs` is set when the runtime served it from its cache. |
| `stale` | The server failed for now. The last page stays on screen. |
| `denied` | The viewer must act (sign in, allow the call). The page is removed. |
| `unavailable` | Neither server is connected. |
| `invalid` | The answer was not an observation page. |

The page says which server answers, and lists every widget that is not live.
When `claude.use("mcp")` resolves `null`, it shows how to connect HoBo.

## Default view

`DEFAULT_DASHBOARD` is an OpenUI program for `@hobo/ui-widgets`: health,
incidents, deployments, service levels, alerts, logs, agent usage and budget.
`composeDashboard` checks it against CUE and the tools the viewer's servers
list before anything is watched.

## Build

```bash
pnpm --filter @hobo/claude-app build
```

The page lands in `dist/page/` (`index.html`, `app.js`, `app.css`), ready to
publish as an artifact.

## Tests

```bash
pnpm --filter @hobo/claude-app exec vitest run
```

`contracts/observations.pact.json` records the connector behavior: local
first, hosted fallback, unavailable, denial, keeping the last page, and an
invalid answer.
