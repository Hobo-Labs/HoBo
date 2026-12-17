# @hobo/claude-app

HoBo's operator dashboard as a Claude app: an artifact page that a person can
install from the Claude desktop app. It reads HoBo through the artifact
runtime's `mcp` capability. Nothing here holds a credential: every call runs
with the viewer's own connector or local server.

## Where the data comes from

Each widget watches one HoBo observation tool, such as `monitoring-health`,
with `watchTool`. `watchObservation` tries the servers in this order and moves
on only when one answers `server_not_connected` or `not_in_manifest`, because
the call never ran:

1. `host:hobo-monitor`: `hobo-mcp --monitor <project dir>`, which serves
   `monitoring-health`, `monitoring-releases` and `monitoring-incidents` for
   one local project (see the CLI README's monitoring section).
2. `host:hobo`: the full local `hobo-mcp`.
3. The hosted `HoBo CI` connector. Every answer is parsed with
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
`defaultDashboard(servedTools)` keeps only the widgets whose tools the viewer's
servers list. If none are listed it keeps all of them, so the page names what
is missing. `composeDashboard` checks the program against CUE and the served
tools before anything is watched.

## Composing dashboards with Claude

When `claude.use("sample")` resolves, the page shows a box to ask for a
dashboard. Pressing Compose sends `library.prompt()` from `@hobo/ui-widgets`,
the names of the tools the viewer's servers serve, and the request to
`sample`. It calls only when the person presses the button. The answer must be
an OpenUI program. `composeDashboard` parses it against the widget catalog and
CUE, and refuses unknown components or tools the servers do not serve. The
page lists the problems and keeps the current dashboard. Widgets only read. A
dashboard may list up to 8 `ToolAction`s, and only for tools the servers serve.

A `not_granted` or `sampling_disabled` rejection hides the box. Other
rejections are parsed as a `SampleFailure` (`data-models/sample_failure.cue`)
and shown as a short note. The page never retries by itself.

## Actions

A `ToolAction` button never calls a tool by itself. Pressing it opens a dialog
with the action's title, summary, tool and input. Only Run calls
`mcp.callTool`, and only once: the button stays disabled after the first press.
The page tries `host:hobo` first and moves to `HoBo CI` only on
`server_not_connected`, because that call never ran. It never retries any other
failure, even a retryable one, since a write's outcome is then unknown. The
answer is shown as text and recorded as an `ActionOutcome`
(`data-models/action_outcome.cue`): `done`, `failed`, `declined` (the person
declined the Claude app's own confirm) or `unavailable`. Without `mcp.callTool`
the buttons are disabled.

## Pinned dashboards

With `db` and the viewer's `user.id()`, Pin this dashboard saves a
`PinnedDashboard` (`data-models/pinned_dashboard.cue`) to
`data/users/<id>/lists/dashboards/<pin id>`. That path is private to the
viewer. A `db` collection path needs an odd number of segments, so the list
sits under `lists/`. Pins are read back with `checkPinnedDashboard`, newest
first, and anything malformed is skipped. Opening a pin composes its program
again against the tools served now.

## Desktop app

`public/index.html` lists the desktop permissions the page uses in its
`claude-artifacts-manifest` tag: `notifications` and `menu-bar`. In the
installed app the page asks for both on a click. Once they are allowed, the
menu bar item shows deploy health: the worst tone of the `monitoring-health`
and `monitoring-releases` widgets. A notification fires for each new failing
row in `monitoring-releases` or `monitoring-incidents` after the first
reading, at most three at a time. The page draws its app icon from the
palette's `--ink` and `--paper` tokens.

The page follows the viewer's `data-theme` (light or dark) before the system
setting. Headings and buttons use Chewy (`src/chewy.woff2`, shipped with the
page); body text is system-ui. Buttons are ink-outlined stickers at least 44px
high with a visible focus ring.

Outside the installed app, `claude.use("desktop")` holds only `install`. When
`install.state()` reads `available`, the page offers Install HoBo as an app,
and Open the HoBo app once it is installed. Both call Claude only on a click.

## Local setup

Register both local servers in the Claude desktop app's MCP settings, with the
project's absolute path:

```json
{
  "mcpServers": {
    "hobo": { "command": "hobo-mcp" },
    "hobo-monitor": { "command": "hobo-mcp", "args": ["--monitor", "/path/to/project"] }
  }
}
```

Run `hobo up` in that project so `monitoring-health` has a lease to report.

## Publishing

The page is published from `dist/page` as a Claude artifact. Its declaration
names `mcp` (the three local sources on `host:hobo-monitor`, and the
observation tools and `drift` on `host:hobo` and `HoBo CI`),
`sample`, `db`, `user`, `desktop` and `ui` with `claims: "all"`. Declare a new
capability before publishing the code that uses it.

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
invalid answer. `contracts/compose.pact.json` records how `sample` answers and
rejections turn into a dashboard, a hidden box or a note.
`contracts/pins.pact.json` records the `db` paths and records for listing,
pinning and unpinning.
