# `@hobo/cli-shell`

The application-independent shell of the `hobo` command line: argument
parsing, the canonical verb list and help text, project discovery, the JSON
result envelope, error classes and output rendering. It holds no command
implementations. `@hobo/commands` builds the CLI on it, `@hobo/app-loader`,
`@hobo/app-scaffold` and `@hobo/deployment-client` throw its errors, and
`apps/ci` and `apps/cd` use its prepare-contract types.

## Entry points

`@hobo/cli-shell`:

- `parseArgv(argv, options)` parses global flags, the verb and its arguments into a `CliRequest`; `parseCliRequest` wraps it and returns help text or a rendered error instead of throwing.
- `assertKnownVerb` rejects a verb outside the canonical list; `unknownVerbMessage` formats that error.
- `CANONICAL_VERBS`, `verbNames`, `projectScopedVerbs` and `GLOBAL_FLAGS` describe the verb surface; each verb may carry `usage` lines and runnable `examples`. `helpText()` and `verbHelpText()` render help, with a `Usage:` and an `Examples:` section per verb.
- `SHELL_OPTIONS` declares each verb-specific flag once: the verbs that accept it, the `CliFlags` field it fills and its kind. Only `--json`, `--camp`, `--cwd`, `--verbose`, `-q` and `--help` work on every verb; any other flag is refused with `RefusedOptionError` on a verb that does not declare it.
- `VERB_SUBCOMMANDS`, `CD_SUBCOMMANDS`, `INCIDENT_SUBCOMMANDS`, `SERVE_SUBCOMMANDS`, `resolveSubcommand` and `acceptedOptions` define per-verb subcommands and their accepted options. Tables cover `cd`, `feature`, `incident`, `serve`, `login`, `access`, `connection`, `identity`, `trails`, `replay`, `station`, `broker` and `offer`; a declared option reaches the handler in `flags.subcommandOptions` under its dashed name, and one a subcommand does not list is refused before dispatch.
- `VerbFlags<V>` and `VerbRunInput<V>` are what a handler of verb `V` receives: the global flags, the shell flags `V` declares and `V`'s subcommand options. Reading any other flag does not compile, and neither does passing the flags to a helper that takes an untyped record. `VerbSubcommandOptions<V, S>` narrows the options to one subcommand. `test/verb-flags.type-tests.ts` holds the negative controls.
- `undeclaredOptions(text, selfParsed)` finds every `hobo <verb> … --option` in a message, usage line or document and returns those `parseArgv` refuses. `ci`, `cd` and `fleet` parse their own arguments, so a caller passes a check for each.
- `defaultContextFactory(request)` builds a `CliContext`, locating the project directory from Bindle markers such as `hobo.bindle.json`, `app.ts` or `.hobo`, and throws `NoBindleError` when a project-scoped verb has none.
- `buildEnvelope` and `publicContext` produce the `CliEnvelope` (`ok`, `verb`, `status`, `code`, `message`, `remediation`, `context`, `data`); a failed result without a code gets `HOBO_CLI_ERROR`.
- `renderSuccess`, `renderError` and `envelopeToRunResult` turn results and errors into a `CliRunResult` (`exitCode`, `stdout`, `stderr`).
- Types `CommandRunInput` (what the dispatcher holds: every flag), `PrepareInput`, `PrepareOutcome` and `PreparedStep` describe the prepare-then-run contract for `up`.

`@hobo/cli-shell/errors`:

- `CliError` carries an exit code, a stable `code` and remediation lines; `UsageError`, `RefusedOptionError`, `NoBindleError` and `BindleImportError` extend it.

The command outcome is modelled in `data-models/command_outcome.proto` and
`data-models/command_outcome.cue`. The envelope defaults are pinned by
`contracts/boundary.pact.json`.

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

## Scripts

- `build` and `typecheck` compile with `tsrs`.
- `test` runs Vitest; `pretest` ensures workspace dependencies are built.
- `lint` runs the repository Biome lint on this package.

## Related

- [`@hobo/commands`](../commands/README.md) implements the verbs.
- [`@hobo/app-scaffold`](../app-scaffold/README.md) and [`@hobo/deployment-client`](../deployment-client/README.md) use its errors.
- [`@hobo/app-loader`](../app-loader/README.md) reports Bindle load failures with its errors.
- [`apps/ci`](../../../../apps/ci) and [`apps/cd`](../../../../apps/cd) use its prepare-contract types.

Its Vitest configs import the shared settings from the root `vitest.config.ts`
or `vitest.core.config.ts`, never from the repository's `scripts/` through `../`.

## Testing

The package `typecheck` covers every file under `test/`.
