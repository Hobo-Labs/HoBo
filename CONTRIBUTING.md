# Contributing to HoBo

Contributions implement and verify useful behavior. Keep code self-documenting and keep documentation focused on behavior that exists.

## Before you start

1. Read [`README.md`](./README.md) for project purpose and current state.
2. Read [`AGENTS.md`](./AGENTS.md) before using an AI coding agent in this repo.
3. Inspect the affected implementation and its tests.
4. Complete the requested behavior and verify the relevant user-facing path.

## What belongs here

Good changes usually fall into one of these buckets:

- Working product code, examples, and fixes.
- Tests and validation that exercise observable behavior.
- Current reference documentation, operational guidance, and repository automation.

Out of scope for now:

- Claiming HoBo is production-ready.
- Adding provider credentials, static secrets, or live cloud dependencies to default tests.
- Adding design or planning documents, deferred tasks, or explanatory code comments.

## Deterministic replay

For the same code revision, ordered inputs, seed and initial state, replay must
reproduce observable results and durable state. This rule follows
[Trigger.dev’s lessons from deterministic simulation](https://trigger.dev/blog/deterministic-firecracker-vms).

- Capture time, identifiers and external results at the live boundary. Pass them
  into folds, projections, planners and simulators. Use a monotonic virtual clock
  for elapsed time and the recorded seed for test choices. Keep real credentials,
  nonces and production entropy on secure sources.
- Give equal-priority work a stable tie-breaker. Use the protocol’s ordering or
  `compareCodeUnits` from `@hobo/core/order` for machine keys. Reserve locale
  collation for human-facing presentation. Preserve versioned digest formats.
- Repeat a bounded case with the same seed and inputs. Compare intermediate
  state at equivalent prefixes and check final results separately across
  alternative interleavings. Report the failing seed and first divergent step.
- When changing durability, interrupt a specific side effect before cleanup,
  restore into a fresh instance, and check for lost, duplicated or stranded work.
  Include a deliberately broken case that the checker must reject.

`pnpm source:guard -- --staged` checks added JavaScript and TypeScript lines in
replay, planner, projection, fold, reducer, canonical ordering, clock and
reference-store paths for direct ambient calls and locale comparisons. Review
aliases, external I/O and scheduling behavior separately. The check cannot
prove replay equivalence.

## Required local checks

Use Node.js ≥ 22.6 (CI is 24; `setup` and `pins:*` need `--experimental-strip-types`) and the repo `packageManager` (`pnpm@12.30.1`). Clone with submodules — a GitHub zip without `external/ts-autocode` is incomplete; `pnpm run pins:fetch` completes a clone made without them, `pnpm run pins:status` checks the checkout against its pin offline, and `pnpm run pins:bump ts-autocode <ref>` moves the pin (commit the gitlink it stages with the change that needs it).

```sh
bash scripts/dev/bootstrap.sh --project-only
pnpm install
pnpm exec turbo run build --filter @hobo/bindles-hono --filter @hobo/cli
pnpm test
pnpm run standards:check
pnpm run docs:cli-lint
pnpm run docs:coverage
pnpm run docs:freshness
pnpm exec node scripts/checks/sdk-contracts.ts
```

The SDK deploy integration always installs into a fresh consumer. Offline pack
processes share a Node compile cache only within that verification. On constrained
workers, set `HOBO_TEST_TIMEOUT` in milliseconds to raise the ten-minute install
limit. Allow time for packaging and the subsequent consumer checks as well.

Root verification uses `node --run` to launch each script in order. Root unit
tasks ignore installed dependencies, build output, Astro state and Turbo logs.
Their inputs still include workspace sources, shared test setup and fixtures.

`pnpm run test:schema` builds core and data-cqrs before loading the CUE checker,
which imports the built core package even in a fresh checkout. It checks every model package against the same clean stamps
as `pnpm run codegen:check:affected`. An empty cache runs the full generator.
Changes to the CUE, Go or Node version pins invalidate all clean stamps.
Subsequent checks revalidate changed inputs and generated files. A symbolic
link in a model or generated tree disables reuse for that package. A link in
the shared generator sources disables reuse for every package. For an
independent regeneration check, run `pnpm run codegen:check`.

Full verification reuses the site build and schema tests through Turbo.
It also caches the root contract, behavior and parity suites together after
the workspace build and unit checks succeed. Package contract tasks retain
their own cache entries. The runner prewarm workflow imports the workspace
builder from a sparse checkout. Include any new builder imports in its
checkout list. Run `pnpm run test:contract`, `pnpm run test:behavior`
or `pnpm run ci:parity-scorecard:check` for a fresh root suite.

The full architecture scan hashes each package's file list and evidence,
the guard implementation, baseline and runtime. Only a successful scan
updates the cache. Run `node scripts/checks/architecture-guardrails.mjs --all --no-cache`
for an independent scan.

`pnpm run install:check` runs a full install from the frozen lockfile every
time. It relinks missing packages and command wrappers and runs the root
prepare hook, even when pnpm's own state says nothing changed.

Turbo retains up to 512 MB of local results for seven days. This gives
multiple site builds room to coexist with cached typechecks. CI's separate
cache pruning policy is unchanged.

Use `pnpm run verify:full` for full verification with the existing caches.
On POSIX systems with Node's `execve`, full verification routes Turbo's plain
`tsrs` and Vitest package scripts directly to their workspace binaries. It still runs the
standard pretest build check. The launcher removes itself from the child PATH
and delegates installs, commands with extra arguments, compound scripts and
custom lifecycle hooks to pnpm. The launcher's source is a Turbo cache input.
With at least four CPUs and 16 GiB of memory, the CLI test task first runs
the Vitest shard whose fixtures can rebuild workspace packages. Once that
shard passes, four duration-balanced shards run in parallel. This keeps CLI
readers from importing files during a Turbo restore. Turbo records success
only after every shard passes.
The shared Vitest configuration lets Node load compiled workspace JavaScript
directly. Changes to the root config or its test home setup also select the
Argo CD suite because it imports that rule. Vite still transforms source
and test files, plus the commands and
app-loader packages that resolve JavaScript specifiers to TypeScript sources.
Within the static and policy stages, up to three independent checks run at
once. The boundary check saves module facts before the test dependency check
reads them. Both checks use the source path and content to identify reusable
results. The standards check uses the native tsrs parser for Vitest configuration
and Pact replay evidence. It checks literal Node test paths directly and falls
back to glob matching for patterns or missing paths.
The release cache test copies the root pnpm pin and uses the same
`pmOnFail` and `verifyDepsBeforeRun` settings as the workspace. Its build runs
offline without changing the lockfile between cache checks.
Each stage prints individual timings and waits for active checks before
returning a failure. Install, schema verification, typecheck, build and test
stages stay ordered. After static checks pass, `verify:pretest` runs the policy
checks alongside schema verification, typechecking and the build. Unit tests
start only after both paths succeed. A failure waits for the other active path
to finish before returning its status.
To measure end-to-end reuse, run `pnpm run verify:full --benchmark`. It times two
complete invocations, including the install check. The first starts with empty
local Turbo, incremental workspace build, lint, code generation, Node, Bun and
Vitest module caches. The second reuses those same directories. A failed phase
stops the benchmark. Use `--cold` to run only the first phase. Both modes leave
the normal caches alone and keep installed dependencies, package downloads,
existing build outputs and the OS page cache available.
During a benchmark the linter skips remote seed downloads. Workspace build
records move to the benchmark cache. Each run keeps its TypeScript project
files in a separate directory under each package’s `node_modules/.cache` so the
compiler still finds the package types. Both phases share these files. The
command removes its own directories on completion or failure.

After merging `main` into a branch that changed dependencies, check the lockfile with `pnpm install --frozen-lockfile`. Git's text merge of `pnpm-lock.yaml` can keep a package entry whose peer suffix names versions `main` already replaced; `pnpm install --lockfile-only --fix-lockfile` rewrites those entries.

Run `node --run typecheck:domain-models` after changing Alchemy or GitHub
Actions CUE and protobuf bindings. The root typecheck also runs this
no-emit project. Its TypeScript 7.1 compiler starts the local mapper in
`scripts/checks/model-mapper` with `--runExternalCode` to resolve type-only
imports against generated TypeScript. Regenerate bindings before checking.
Use `node --run test:domain-verification` for the compiled checks and
`node --run bench:domain` for warm prediction timings.

Optional local hook:

```sh
pnpm run prepare-hooks
```

For Impeccable live-preview changes, install Playwright's headless shell
(`pnpm exec playwright install chromium-headless-shell`) and run
`node --test scripts/test/impeccable-framework-capture.test.ts`.
The test exercises framework-mounted previews and capture fallback in a browser.
It and `impeccable-session-recovery.test.ts` find the browser by launching it,
skip without one on a developer machine, and fail without one in CI
(`CI=true` or `HOBO_REQUIRE_BROWSER=1`); the `scripts-tests` CI job installs
the headless shell for them. That first launch runs in a `before` hook, so a slow
cold start does not count against a test's own time limit. Before, they checked for the full Chromium build,
which CI never installs, and so skipped there.

The Bombadil eval (`apps/cli/test/evals/browser-pages.bombadil.eval.test.ts`)
explores the GitHub App hand-off and secret-capture pages in the full Chromium
build or, as in CI, the headless shell. Its eight explorations run side by side
(about 40 s instead of 68 s), since each mostly waits out its 12 s budget. Run
under the headless shell, which denies clipboard access, it found that the
hand-off page's Copy button left a rejected promise unhandled; Copy now selects
the code instead when the clipboard refuses.

### TypeScript commands

Run `pnpm run typecheck:root` for root checks and `pnpm run build:packages` for
workspace emission. Both use tsrs. The root project covers `scripts/`, `test/`,
`tools/oxlint`, `tools/cue-ts` and the root Vitest configs. It leaves out the two
SDK acceptance children in `scripts/release`, which the release type-checks
against the packed SDK in a clean consumer. The import scanner uses its native AST guards
and releases each parsed source after traversal. A compiler version change
invalidates saved module facts.

Root scripts and tests import built workspace entries through the root
`package.json` imports map. Use `#hobo/<package>` or its exported subpath,
map it to the package's published output, and make sure the consuming root
task depends on that build in `turbo.json`. Turbo includes the entire closure
of root workspace dependencies in every task hash, including test files.
Only the shared source-only model checker stays linked at the root for the
verification skills. Packages still declare their own workspace dependencies.
The domain checks in `scripts/checks/model-contracts.mts` run through
`tsconfig.domain-models.json` and resolve those imports from the root. The
mapper under `scripts/checks/model-mapper/` has its own package scope.

Use TypeScript 7.1.2 for every workspace, starter and transitive compiler
dependency. Use `typescript/ast` and `typescript/sync` for new compiler API
consumers. The pnpm patch adapts existing root imports to those 7.1 APIs.
Legacy source scanners request syntax diagnostics lazily through the native
transpiler. AST-only consumers pay for a single parse. A source file that an open
program still holds keeps its first diagnostics when it is parsed again.
The SDK bundler copies the adapter for consumers outside this workspace.
The agent plugin includes the native executable for the build platform.
Pulumi must resolve the installed compiler even when loading its automation
helpers. Run `node scripts/test/typescript-consumers.test.ts` after changing
the compiler or the Pulumi pin.
The technical standards check rejects a mixed compiler lockfile.
Run `node --run typecheck:domain-models` to check generated Protobuf and CUE
contracts. This toolchain change leaves PACT contracts unchanged.

`pnpm run test:scripts` builds the example site’s dependencies
before the production WIT integration imports the browser and deployment providers.

## Documentation rule

Docs must move with code. If you touch code, tests, scripts, workflows, package metadata, hooks, or agent tooling, update the closest relevant documentation in the same pull request.

Follow the [documentation writing and maintenance guidance](./docs/index.md#writing-and-maintaining-docs), then use this checklist:

- README still describes the repo accurately.
- Reference documentation describes the behavior that ships.
- New public commands or examples pass `pnpm run docs:cli-lint`.
- New JavaScript-family implementation files follow the repository's TypeScript standards.

## Licensing of contributions

HoBo is released under the [MIT Licence](./LICENSE), and contributions come in on the
same terms — **inbound equals outbound**. By submitting a contribution you agree that
it is licensed under the MIT Licence in `LICENSE`, and you keep the copyright in your
own work. There is no CLA and no copyright assignment.

Sign off each commit with the [Developer Certificate of Origin](https://developercertificate.org/):

```sh
git commit -s -m "feat(scope): ..."
```

`-s` appends a `Signed-off-by:` trailer using your `user.name` and `user.email`. The
DCO is a statement that you wrote the contribution, or otherwise have the right to
submit it under the project's licence — it is not a copyright transfer.

If you forget, `git commit --amend -s --no-edit` fixes the last commit and
`git rebase --signoff <base>` fixes a branch.

Two rules that keep the licence surface clean:

- **Don't paste code you don't have the right to relicense** — including
  copyleft-licensed code and output you are not permitted to redistribute under MIT.
- **New dependencies must pass `pnpm run licenses:check`**, which enforces the
  permissive allowlist in `scripts/checks/licenses.ts`. If a dependency's licence is
  not listed, raise it in the PR rather than editing the allowlist silently.
  The check also requires `"license": "MIT"` in every workspace manifest, and a
  LICENSE file beside every package that is not `"private": true`, listed in its
  `files` when it has one, so the published tarball carries it. A dual-licensed dependency passes when any term is
  allowed. Only dependencies reachable from a publishable package fail the check;
  development-only ones are reported without failing it. Without
  `node_modules/.pnpm` the dependency half reports SKIPPED rather than passing.

## One package per PR

Keep each PR small enough to review, test and revert independently. Give it one
purpose and change at most one pnpm workspace package, including its tests and
docs. Split unrelated work even within a package. Include shared files such as
the root lockfile only when required by that change. Send standalone repository
tooling or documentation changes in a separate PR. A problem you fix under the
Boy Scout rule in another package gets its own PR too; stack your branch on it
when your change needs the fix.

Workspace lookup uses the deepest matching pattern in `pnpm-workspace.yaml`.
A wildcard match that also contains a more specific workspace stays a container
even if the child manifest is missing. List the parent explicitly when it also
owns a package, as with `apps/ci` and `apps/ci/platform`. Package lookup checks
the current manifest each time. See the [app](apps/AGENTS.md) and
[package](packages/AGENTS.md) placement guides before adding a workspace.

A vertical feature spanning packages **requires a PR stack**, even for one
issue. For example, introduce a compatible contract in `packages/core` against
`main`, expose it in `packages/sdk` against the core branch, then use it in
`apps/cli` against the SDK branch. Open and link one PR per layer. Keep each
layer working with its dependencies and name the next layer in the description.

The pre-commit hook checks both the index and the cumulative PR diff. Preview
it with `node scripts/checks/pr-scope.mts --staged --base=origin/main`.
If `lint:pr-scope` lists multiple packages, split them onto separate branches.
Separate commits on one branch still count together. For an upper layer, set
`HOBO_ARCHITECTURE_BASE=<parent-branch>` when committing and run
`pnpm agent:check -- --base=<parent-branch>` before review.

A stack lands as one PR: merge each layer into its parent from the top down,
then queue the bottom PR. CI checks each folded layer against the workspace
layout at its tip. If the bottom PR advances after a child branches off,
shared commits count toward the parent alone. Registering a nested workspace in a later layer does not
change ownership of files in an earlier one. The commits a layer adds, and
any change made while merging it beyond git's
automatic merge, must stay within one package. The pre-commit hook applies the same rule to a fold merge you
commit locally: it reads the pending `MERGE_HEAD` as a folded layer, so you
can commit the merge against the bottom PR's base without overriding
`HOBO_ARCHITECTURE_BASE`. A layer squash-merged into its parent on GitHub
lands as one commit with a `(#N)` subject; CI checks that commit as its own
layer too. A layer that already contains its parent is checked by its net
diff against that parent, so a stack folded into the bottom PR in one merge
is still checked layer by layer. That holds when the parent is merged up
into a layer that already holds folded layers above it: each folded layer
keeps its own check. When you merge `main` into a stack, resolving
a file that both `main` and the stack changed counts as its own layer.
Files git cannot merge on its own are checked one package at a time, together
with any other change the merge makes inside those packages.
The hook checks an ordinary commit on the bottom PR of a folded stack the same
way, layer by layer.
CI checks the PR merged into `main` with the same layers as the PR itself.
A layer counts only the files the PR still changes against its base, so the
commits of a parent layer that was squash-merged into `main` stop counting once
`main` is merged into the stack.
A commit whose patch is already on the base, such as the bottom layer after
its PR was squash-merged into `main`, counts toward no layer, so the rest of
the stack can keep landing on top of it.

## Pull request expectations

Use offline checks and fixtures to validate drafts. Advance the draft after
local review and required checks pass, even when live evidence is pending.
For a changed channel between deployed components, link the qualification
issue. Record the observation there after an authorized deployment.

Mark each layer ready once it is reviewed and passes its local checks; a
stacked layer keeps targeting its parent. PR CI runs on every ready layer
against its own base. Do not retarget layers to `main`,
land them one at a time, or merge `main` into every layer: each of those
reruns CI on work that cannot land yet. `pnpm run stack:land` lands every
stack as one unit. It merges each ready layer into the one below, top down,
and queues the `main`-based PR, which the merge queue tests and squashes into
`main` once for the whole unit. It previews by default; add `--apply` to land, `--pr=N`
for one stack and `--max=N` to cap the layers. A draft layer holds itself and
everything above it. A refusal stops before queueing and names the layer to fix. An open PR that belongs to no stack is reported rather
than skipped: `orphaned` when the branch under it is neither `main` nor an open
PR's branch (usually the branch of a layer that already merged, which GitHub
keeps as the base until it is deleted), and `held` when its stack forks or when
two open PRs have the branch under it. With
`--pr=N` on such a PR, `stack:land` lands nothing and exits 1. The `main`
ruleset allows only squash merges, but the layers fold with merge commits,
which the repository settings allow. GitHub refuses its
merge endpoint for stacked PRs, so `stack:land` builds that merge commit with git,
signs it off with your git identity, pushes it to the layer below and waits for
GitHub to mark the layer merged; a layer whose branch moved past its reviewed head
is refused. The folded layers stay
merge commits, so `lint:pr-scope` checks each layer as one package; a squash would
fold the whole stack into one commit that spans every layer's package. Keep ready PRs ready and fix
failures on the same branch.
Work a layer dropped when it was restacked does not count against it.

Every PR should include:

- Commits signed off with the DCO (`git commit -s`), per [Licensing of contributions](#licensing-of-contributions).
- Purpose and scope.
- Affected behavior and components.
- Tests and validators run.
- Documentation updated, or a clear reason no docs were needed.
- Known limitations and environment constraints.

Shared-pin dependency bumps that affect peer-dependency closures (such as pg, ws, rivetkit, and React types) can pin the target version under overrides in pnpm-workspace.yaml first so per-package PRs land without splitting peer instances.
