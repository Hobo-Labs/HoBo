# `@hobo/cli-shell`

Command-line parsing, context, errors and output formatting for the `hobo` CLI.

## Project discovery

A verb finds its project by walking up from `--cwd` to the first directory that holds
a project marker (`hobo.bindle.json`, `bindle.ts`, `app.ts`, a `.hobo` directory, and
the others `src/context.ts` lists). Two rules bound that walk:

- The user's own HoBo home is not a project for the directories beneath its parent.
  `.hobo` under the user's home, and the directory `HOBO_HOME` names, are skipped in
  every ancestor of the start directory, so a directory under `$HOME` does not
  resolve to `$HOME`. The start directory itself still counts: a command run in
  `$HOME` (the official CLI image's working directory) keeps its `.hobo`. Any other
  marker in `$HOME` counts everywhere.
- `HOBO_CEILING_DIRECTORIES` lists directories (separated by the platform's path
  delimiter) the walk does not move up into, as `GIT_CEILING_DIRECTORIES` does for
  Git. Relative and empty entries are ignored, and the start directory is always
  examined.

A marker is taken as it is found: its owner and mode are not checked.
