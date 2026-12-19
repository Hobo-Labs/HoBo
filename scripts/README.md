# Repository scripts

Repository-level automation that does not belong to one workspace package.
A script that serves a single package lives in that package; a standalone tool
with its own modules lives under `tools/`.

| Folder | Holds |
| --- | --- |
| `agent/` | Agent session hooks and policies, MCP launchers, agent tool setup and the agent plugin build. |
| `checks/` | Repository gates and linters run by `package.json` scripts, the pre-commit hook and CI, with their data files. |
| `ci/` | Steps that GitHub Actions workflows and the CI runner image run. |
| `dev/` | Local development: bootstrap, git hooks, the script launcher, test runners and `agent:check`. |
| `lib/` | Modules shared by the other folders. |
| `ops/` | Operator-run verification and acceptance lanes that touch live systems. |
| `release/` | Release and deployment steps. |
| `test/` | Tests for every folder above, one flat directory named after the script under test, plus `fixtures/` and `support/`. |

Scripts read a dynamic key from parsed JSON or YAML as an own property only,
and tests that tamper with a parsed fixture copy it into a null-prototype record
(`withFields` in `test/support/json-overlay.ts`), so a key such as `__proto__`
or `constructor` stays data. Records built from iterated entries go through
`Object.fromEntries` or a `Map`, so such a key is kept as data there too.

The provider-region test fixture reads the catalog sources directly so tests
using it do not require a separately built cloud catalog package.

Scripts order versions, timestamps and composite keys with the comparators in
`packages/internal/core/kernel/src/order.ts`, imported from source.

Run a script through its `package.json` entry where one exists (`pnpm run <name>`,
or `node --experimental-strip-types scripts/dev/run-script.mts <name>` without pnpm).

Scripts read environment variables and flags through
[`lib/input-schemas.mts`](lib/input-schemas.mts): an unset or empty variable
takes the script's default, and a value its CUE schema refuses (blank or padded
text, or a worker count, timeout or `SOURCE_DATE_EPOCH` that is not a whole
number in range) stops the script with an error naming the variable instead of
falling back to the default. Keyed collections built from input use
`uniqueEntries` from the same module: an identical repeat is kept once, and two
different entries with one key throw `DuplicateKeyConflict`. The module loads
the `@hobo/core` kernel sources directly, so it runs before `pnpm install`
([`test/input-schemas.test.ts`](test/input-schemas.test.ts)).
