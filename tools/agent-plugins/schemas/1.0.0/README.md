# Vendored Agent Plugins 1.0.0 schemas

Verbatim copies of the Agent Plugins 1.0.0 JSON Schemas that gate
`apps/agent-plugin` (`pnpm run agent-plugin:check`):

- `plugin.schema.json` — <https://agent-plugins.org/schemas/1.0.0/plugin.schema.json>
- `mcp.schema.json` — <https://agent-plugins.org/schemas/1.0.0/mcp.schema.json>

`plugin.json` `version` must stay on the fixed alpha train derived from
`version.json` (`versionHeightOffset` included) and nbgv. When the checked
change touches the plugin's version inputs (`apps/agent-plugin/**`, the synced
`hobo-setup` and `hobo-deploy` skill sources, the synced
`docs/development/agent-tooling.md` section, `version.json`, and the plugin build, check,
and nbgv scripts), the version must exactly equal the train value at the
reviewed commit; otherwise the inherited pin is reported as a note. The
scope is measured from the checkout, so tests of the pin rules pass a
`versionScope` instead of reading the CI checkout's diff. On
pull-request CI the gate verifies the branch tip from `HEAD^2`,
`GITHUB_SHA^2`, the GitHub event payload, and `GITHUB_HEAD_SHA`; disagreeing
or unverifiable sources fail closed. A squashed single-parent merge-group
commit and a main `push` are measured at `HEAD`, the commit that lands; when
they touch the inputs the version must be newer than the parent's. Shallow
checkouts fail closed because nbgv height needs full history. During a staged
commit the gate validates the staged `plugin.json` blob, scopes the change to
the staged diff (against `MERGE_HEAD` during a merge), and expects the height
of the commit being made. Version computation failures fail closed;
`HOBO_AGENT_PLUGIN_SKIP_RELEASE_TRAIN=1` is an explicit local-only skip. The
gate rejects that skip under any recognized CI signal, including TeamCity,
GitLab, CircleCI, Buildkite, and CodeBuild, even when version computation would
otherwise succeed; Turbo's `HOBO_*` passthrough does not weaken the CI
requirement.

`mcp.json` is parsed against `mcp.schema.json` and then semantically validated:
stdio executables must resolve as a PATH command or a contained
plugin-rooted path, and HTTP/SSE endpoints must use `https` with a public DNS
hostname (no IP, credential, expansion, or traversal). Vendored schema bytes
are pinned by `MANIFEST.sha256` and checked before those gates run.

Source: agent-plugins.org, checked 2026-11-20. If the upstream schemas
change, re-vendor both files in the same change and update this date.
