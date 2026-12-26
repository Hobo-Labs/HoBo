# @hobo/claude-app

HoBo's operator dashboard as a Claude app: an artifact page that a person can
install from the Claude desktop app. It reads HoBo through the artifact
runtime's `mcp` capability. Nothing here holds a credential: every call runs
with the viewer's own connector or local server.

## Where the data comes from

The page has two views. Monitor reads one server: `host:hobo-monitor`, which is
`hobo-mcp --monitor <project dir>` on the viewer's computer (see the CLI
README's monitoring section). It serves `monitoring-health`,
`monitoring-incidents` and `monitoring-releases` for that one project, only
reads, and needs no credentials. Commands calls the verb tools of
`host:hobo`, the full `hobo-mcp` server (see Commands below). The page declares
no connector, so Claude's access prompt lists only these two local servers.

`main.tsx` asks `mcp.listTools()` which of those tools the monitor serves.
`defaultDashboard(servedTools)` keeps only the widgets backed by a served
tool, and returns nothing when none is served; the page then shows how to
connect instead of empty cards. Each widget watches its tool with `watchTool`
and parses every answer with `parseObservationPage` from
`@hobo/mcp/observations`, so the page accepts only what the observation CUE
allows. The app builds one widget library and hands each new page to the
widgets through `WidgetDataProvider`, so a widget redraws in place and open
details, focus and scroll survive the next answer.

Each widget reports a `SourceStatus`, defined in
`data-models/source_status.cue`:

| State | Meaning |
| --- | --- |
| `connecting` | Watching the monitor, no answer yet. The card shows a loading bar. |
| `live` | Showing the monitor's latest page. `storedAtMs` is set when the runtime served it from its cache. |
| `stale` | The monitor failed for now. The last page stays on screen. |
| `denied` | The viewer has not allowed the call. The page is removed. |
| `unavailable` | The monitor is not running (`server_not_connected`) or the page may not call the tool (`not_in_manifest`). |
| `invalid` | The answer was not an observation page. |

When every widget is `unavailable`, the page replaces the grid with the setup
steps and a Check again button. The page cannot tell a server that is not
installed from one its published declaration does not grant, so the steps also
say that an installed server still needs the owner to grant it. Otherwise it shows at most one notice, for the
worst of `invalid`, `denied` and `stale`. When `claude.use("mcp")` resolves
`null`, the page asks to be opened in the Claude desktop app.

## Default view

`DEFAULT_DASHBOARD` is an OpenUI program for `@hobo/ui-widgets` titled
Overview: health, incidents and deployments, plus service levels, alerts and
logs for a monitor that serves them. `composeDashboard` checks the program
against CUE and the served tools before anything is watched.

## Layout

The header holds the HoBo title, the Monitor and Commands view switch, Install app (outside the installed app) and
New dashboard (when `sample` resolves). New dashboard opens the composer;
it closes once Claude's layout is shown. The dashboard tabs appear only when
there is a pin or an unpinned composed dashboard, and the dashboard's own
heading is then visually hidden so the title is not shown twice.

## Composing dashboards with Claude

When `claude.use("sample")` resolves, New dashboard opens a box to ask for a
dashboard. Pressing Compose sends `library.prompt()` from `@hobo/ui-widgets`,
the observation tools the monitor serves (`observationSources`, read from the
`#ObservationSource` CUE enum of `@hobo/mcp`), the HoBo commands the `hobo`
server serves, and the request to `sample`. It calls only when the person presses the button. The answer must be
an OpenUI program. `composeDashboard` parses it against the widget catalog and
CUE, and refuses unknown components, widget sources the monitor does not
serve and actions that name no served command. A
refused program goes back to `sample` once, with the problems listed, for a
corrected program. If that one is refused too, the page says so in plain
words, folds the problems under "What HoBo refused" and keeps the current
dashboard. Widgets only read. A dashboard may list up to 8 `ToolAction`s, each
naming one HoBo command. With no `hobo` server, Claude is told to add none.

A `not_granted` or `sampling_disabled` rejection hides the box. Other
rejections are parsed as a `SampleFailure` (`data-models/sample_failure.cue`)
and shown as a short note. The page never retries by itself.

## Actions

A `ToolAction` button never calls a tool. Pressing it opens the Commands view
on the command it names, where the person checks the arguments and runs it with
that view's own safeguards: terminal-only verbs say so, and a verb that removes
resources asks first. Picking a command in the list, or pressing an action,
brings its panel into view, which matters on a phone where the list comes
first. The monitor cannot take actions: its one other tool,
`cd`, only reads `status` or `logs`.

## Commands

The Commands view runs every HoBo verb. `src/verb-catalog.ts` builds its list
from `CANONICAL_VERBS` and `verbHelpText` in `@hobo/cli-shell/verbs`, so a new
verb appears without a change here. Verbs are grouped by role. Each one shows
its summary, its help paragraphs, its usage and its examples, and is marked
Reads only (read-only, diagnostics and observability roles), Makes changes,
or Removes resources (`down`, `erase`). A verb that removes resources asks for
a second press before it runs. `serve` runs until it is stopped, so it has no
Run button: the view says to start it in a terminal, and `hobo-mcp` refuses it
with `HOBO_MCP_LONG_RUNNING` (as it does `dev --serve`). `cd` has
no Run button either: `hobo-mcp` refuses it (`MCP_SCOPE_DENIED`) unless a
delegated CD host is configured, so the view says to run it from a terminal and
to set up HoBo CD by asking Claude in a chat.

A reply that needs the owner (`relay_login`, `choose_secret_store`,
`capture_secret`, `store_owner_entries` or a `HOBO_OWNER_SIGN_IN` step) shows
"Continue in a chat" instead of that step: those tools are left out of the
Claude app, so the owner asks Claude in a chat and HoBo asks them privately.
The step's sign-in link is shown neither in the steps nor in the JSON.

Run calls `mcp.callTool("host:hobo", <verb>, {cwd, camp, args})` once, with
`cache: false`. The project folder and Camp are saved as a `CommandSettings`
record (`data-models/command_reply.cue`) at `data/users/<id>/commands`, which
is private to the viewer. HoBo's reply envelope is parsed as a `CommandReply`
and shown as its state, code, message, steps and details; arrays of records
become tables and nested records fold away. Labels spell acronyms the usual way
(`primaryUrl` reads "Primary URL"), a nested value that repeats a top-level one
is shown once, only long unbroken values such as hashes wrap mid-token, and a text value over
280 characters (a served page body, say) opens folded behind a one-line preview. A `tool_error` rejection carries
the same envelope in its `result`, and a result marked `isError` counts as a
failure. Help comes back as `{"raw": …}` and shows as plain text; a refusal
with only `code` and `message` shows as a failed reply. Stop aborts the call. A declined call, a
stopped call and a missing server each show their own notice. Explain with
Claude asks `sample` for a plain reading of the reply.

The owner tools (`capture_secret`, `choose_secret_store`, `relay_login` and
the rest) are not on the page: credentials stay in the viewer's own secret
store, reached by `hobo-mcp` on their computer.

## Pinned dashboards

With `db` and the viewer's `user.id()`, Pin this dashboard saves a
`PinnedDashboard` (`data-models/pinned_dashboard.cue`) to
`data/users/<id>/lists/dashboards/<pin id>`. That path is private to the
viewer. A `db` collection path needs an odd number of segments, so the list
sits under `lists/`. Pins are read back with `checkPinnedDashboard`, newest
first, and anything malformed is skipped. Opening a pin composes its program
again against the tools served now. If a tool it needs is no longer served,
the page says the dashboard cannot be shown, asks the person to unpin it and
ask again, and folds the problems under "What HoBo refused".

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
`install.state()` reads `available`, the header offers Install app, and Open
app once it is installed. Both call Claude only on a click.

## Local setup

Register the monitor in the Claude desktop app (Settings, Developer, Edit
Config), with the project's absolute path, and restart Claude:

```json
{
  "mcpServers": {
    "hobo-monitor": { "command": "hobo-mcp", "args": ["--monitor", "/path/to/project"] }
  }
}
```

Run `hobo up` in that project so `monitoring-health` has a lease to report.
The page shows the same steps when the monitor is not running.

For Commands, add the full server as `hobo` (the HoBo desktop extension does
this and keeps the store password in the system keychain):

```json
{
  "mcpServers": {
    "hobo": { "command": "hobo-mcp" }
  }
}
```

## Publishing

The page is published from `dist/page` as a Claude artifact. Its declaration
names `mcp` (the three monitoring tools on `host:hobo-monitor` and the verb
tools on `host:hobo`), `sample`,
`db`, `user`, `desktop` and `ui` with `claims: "all"`. Declare a new
capability before publishing the code that uses it, and publish before
dropping one.

## Build

```bash
pnpm --filter @hobo/claude-app build
```

Rolldown bundles the script and esbuild bundles the stylesheet. The page lands
in `dist/page/` (`index.html`, `app.js`, `app.css`), ready to publish as an
artifact. `app.js` is one script with its third-party license notices inline.

## Tests

```bash
pnpm --filter @hobo/claude-app build
pnpm --filter @hobo/claude-app exec vitest run
```

`test/page-bundle.test.ts` reads the generated `dist/page/app.js`, so direct
Vitest invocations need the build first. Turbo's `test:unit` task declares the
same-package build dependency for affected and merge-queue lanes.

`contracts/observations.pact.json` records the connector behavior: a live
page, the monitor not running, a tool the page may not call, denial, keeping
the last page, and an invalid answer. `contracts/compose.pact.json` records how `sample` answers, how many times it is asked, and
rejections turn into a dashboard, a hidden box or a note.
`contracts/pins.pact.json` records the `db` paths and records for listing,
pinning and unpinning. `contracts/commands.pact.json` records the verb calls:
the input sent, reading the envelope from a reply or a `tool_error`, plain
text, help wrapped as `{"raw": …}`, a refusal that carries only a code and
message (such as `MCP_SCOPE_DENIED`), a declined call and a missing server.
