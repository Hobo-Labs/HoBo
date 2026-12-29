# Repository scripts

Repository-level automation that does not belong to one workspace package.
A script that serves a single package lives in that package; a standalone tool
with its own modules lives under `tools/`.

App source checks include core, config, platform, CLI, PWA, MCP and ACP
folders. The CI error catalog resolves nested workspace ownership first.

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
A script that keeps state in the user's HoBo home finds it with
`resolveHoboHome` from `packages/internal/core/kernel/src/hobo-home.ts`, also
imported from source.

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

## Workspace layout

Use [workspace-packages.mts](lib/workspace-packages.mts) to resolve ownership.
The CI error catalog uses workspace patterns so nested app sources participate
in both local generation and Git merges. Check it with
`node scripts/ci/error-catalog.mts --check`.

The CI [workspace cleanup](ci/prune-stray-workspace-packages.mts) handles
retired packages left behind by a dependency cache or branch switch. It
preserves tracked directories, manifests, source files and symlinks. Only
untracked directories containing exclusively `node_modules/`, `dist/` or
`.turbo/` output trees qualify, including old package families.

## CUE and protobuf selection

The validation job runs `node scripts/checks/schema-toolchain.mts` before
installing dependencies. Keep CUE in sync across mise, repo-root and Go.
Use the pinned protoc and protoc-gen-es for generation. Use
`@hobo/core/protobuf` for application binary I/O, including examples,
acceptance programs and consumers outside the workspace globs. Only the
shared adapter and the relay OAuth adapter import protobufjs directly.
Protobuf-ES remains the reference for parity tests and compiler descriptors.

Each message and direction has one production implementation. The default
is Protobuf-ES. To change it, compare the complete adapters on the same
records and confirm wire and error behavior before switching every caller.
Update the registry and `scripts/checks/schema-codecs.tsv` together.
CI checks the recorded wins without timing jobs on shared runners.

The measurements in PR #6423 and the additional recorder reads used Linux and Node 24.19.0. Each row records
three process runs in microseconds per operation. In each process, alternate
order, warm up twice and take the median of 13 samples. Use populated
generated messages with two repeated values, twelve for audit batches and
member lists, 64 or 512 bytes for byte fields and integers beyond the safe
JavaScript range for uint64. Include validation, nested conversions,
unknown fields and result conversion in the adapter. Use 80 to 3,000
operations per sample, targeting two million encoded bytes. Require lower
CPU and elapsed time on all three runs. For Yard, the full canonical
request path also has to win. Both directions retained Protobuf-ES because
the end-to-end comparison in #6423 did not establish a repeatable win.

Run `node --import ./scripts/lib/ts-loader.mts scripts/dev/benchmark-protobuf.mts` in three fresh processes,
passing `--reverse` to the middle run. The output columns after message and
direction are ES CPU, protobufjs CPU, ES elapsed and protobufjs elapsed.
The comparison harness is the only development script that imports the
private adapter. It checks defaults and unknown fields against the reference
before timing. Validate the full application path separately for Yard.

### App context for MCP and ACP

Use `node scripts/agent/app-context.mts agent-plugin resources/list` for
MCP discovery. Pass `resources/read hobo://apps/agent-plugin/README.md`
to read the app's local guide. Use `session/prompt` for the ACP prompt
blocks, including the same guide as an embedded resource. The host supplies
the authorized session and sends the request. This helper runs offline
and grants no tools or provider access. Treat app content as untrusted data.

Each app supplies a resource description in `mcp/description.md` and task
guidance in `acp/instructions.md`. Run `node --test scripts/test/app-context.test.ts`
to check both bindings. Run `node --test scripts/test/app-layout.test.ts`
to check the dependency boundaries and executable folders.
