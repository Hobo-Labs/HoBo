---
type: Agent Tooling Reference
title: "Agent tooling"
description: "Third-party AI-coding tools plus repo-local repo, sdlc, and optimizexp skills are wired into this repo for Claude Code, Cursor, Codex, and GitHub Copilot CLI."
tags: [hobo, agent-tooling.md]
---

# Agent tooling

Every harness follows the repository rules in [`AGENTS.md`](../../AGENTS.md):
write self-documenting code, track outstanding work in HoBo Linear, and keep
planning and design documents outside the repository. Create and retain
them in HoBo Linear or another authorized external tool.

At session start, Codex, Claude Code, Gemini and Cursor load the Bindles
and Yards section of [the repository rules](../../AGENTS.md#bindles-and-yards).
The hook accepts LF and CRLF checkouts. Copilot reads the same rule in
its repository instructions. A Bindle is an application package. A Yard
represents a cloud hosting provider. Local hosting is the only exception.
For a deployment claim, check the Bindle, selected Yard, deployment
record and running application together.

Agent edit hooks, the shared pre-commit hook, and CI run the
common `source:guard` ([`scripts/checks/source-policy.mts`](../../scripts/checks/source-policy.mts)) on new
comments (a comment whose text changed only in whitespace, as a formatter
re-indents it, is not new) and added or changed planning or design documents in the languages it
recognizes: JavaScript, TypeScript, shell, Python, CSS, and HTML; YAML, Rust,
Go, C, C++, Java, Kotlin, Ruby, Lua, and Swift through ast-grep; and the
contract languages — Prisma, CUE, Protobuf, WIT, SQL, and TOML — lexed by
[`scripts/lib/source-comment-lexer.mts`](../../scripts/lib/source-comment-lexer.mts), whose
dialect-aware lexer keeps triple-quoted strings and raw-string hash delimiters
out of the comment set. The languages and source templates listed in
[`AGENTS.md`](../../AGENTS.md) — Astro included — complete the coverage list.
Tool directives such as `oxlint-disable-next-line <rule>` are allowed, but an
ESLint or Oxlint disable or enable directive that carries a `-- <reason>`
explanation is refused like any other explanatory comment. Commit checks read staged content, CI checks the PR diff, and the worktree
check also finds ignored agent planning artifacts; it does not inspect other
languages or unchanged content. For renamed files, it compares against the
original path so existing comments remain allowed while newly added comments
are checked. During a staged merge it compares against every parent, so content
inherited unchanged from either side is not treated as a new merge edit. A
multiline comment assembled from changes on both sides is still checked. The
PR check still examines the full diff against its base.
[`scripts/checks/comment-free-packages.json`](../../scripts/checks/comment-free-packages.json)
lists the packages that hold no explanatory comments. A changed file in a listed
package is checked whole, so an existing comment there is refused too, and a
change to the list checks every file of every listed package. In a listed
package, state a constraint that the code does not show in a name, a type, a CUE
rule or a test, or in the package README. Add a package to the list once its
comments are gone, and update its entry when it moves.

An edit to an existing
planning or design document passes when it only removes lines or repoints
existing links, with their text unchanged, to Linear or to a commit-pinned
`https://github.com/Hobo-Labs/HoBo/blob/<sha>/` URL; repointing a link to any
other target is refused. A Markdown file counts as a planning or design
document when it sits under a `design(s)`, `plans`, `roadmaps`,
`architecture(s)`, `adr(s)`, `rfc(s)` or `proposals` directory; when it is named
`design`, `roadmap` or `plan`, ends in `-design`, `-roadmap`, `-plan`,
`-architecture`, `-adr`, `-rfc` or `-proposal` (or the `_` forms), or is named
`architecture`, `adr`, `rfc` or `proposal` with an optional `-` or `_` suffix;
or when its front matter `type` names a plan, design, roadmap, architecture,
RFC or proposal.

The anti-slop installer leaves its comment-required assertion rule disabled so
the lint configuration follows the same source policy.

The repo-local anti-slop rule `no-untrusted-record-member-access` flags `in`,
computed keys, `Object.assign` and object spread on parsed records (values
from `JSON.parse`, `.json()`, YAML parsers, or typed `JsonObject`,
`Record<string, JsonValue>` or `UntrustedRecord`), where a key such as
`__proto__`, `constructor` or `toString` would act as a member instead of
data. Read such keys with `Object.hasOwn`, build records with
`Object.create(null)`, or parse into a `Map` with `parseUntrustedRecord` from
`@hobo/core/untrusted-record`. `scripts/test/anti-slop-untrusted-record.test.ts`
holds its flagged and allowed fixtures.

Third-party AI-coding tools are wired into this repo for **Claude Code**, **Cursor**, **Codex**, and **GitHub Copilot**. Install binaries with [`../../scripts/agent/setup-tools.sh`](../../scripts/agent/setup-tools.sh). The checked-in `repo`, `sdlc`, `alchemy-domain`, `gh-stack`, and `optimizexp` skills follow the common rules in [`../../AGENTS.md`](../../AGENTS.md).

For EffectTS and Alchemy v2 work, [`tsconfig.base.json`](../../tsconfig.base.json) enables `@effect/language-service` through `@effect/tsgo` (`pnpm run typecheck:effect -- --staged` checks only impacted Effect/Alchemy packages; changes to the checker, `tools/effect-tsgo/package.json`, or either root TypeScript config run diagnostics across every Effect and Alchemy workspace; `--packages=<pkg>` accepts short or workspace-relative names and fails closed if none match; a git listing failure exits `2`), [`oxlint.config.ts`](../../oxlint.config.ts) enables the vendored `anti-slop-effect` rule on Effect/Alchemy domain, cluster, and IaC paths, and `pnpm run lint:domain-boundaries` verifies that every `@alchemy.run/domain` model stays free of raw I/O, `../host` layer escapes, case-sensitive secret-shaped fields, and ships both `await Effect.runPromise(story())` and `@alchemy.run/domain/Story` BDD story tests while treating `rivetkit` and `@alchemy.run/*` as domain-pure imports. Session hooks in [`scripts/agent/session-policy.mts`](../../scripts/agent/session-policy.mts) also refuse unfiltered `turbo run build test` alongside other broad test sweeps unless `HOBO_ALLOW_BROAD_TESTS=1` is set. Agents look up Alchemy docs from `https://alchemy.run/llms.txt` (fetching `https://alchemy.run/llms-full.txt` only for specific per-resource API references) and read version-matched Effect v4 docs in `node_modules/effect/AGENTS.md`.

Alchemy generates external operations whose Effect environment includes
`RuntimeContext`. When the checker flags this documented requirement on an
external system, declare it with `/** @effect-expect-leaking RuntimeContext */`
on the class. Keep the directive bare. For unexpected requirements, provide
the missing service at the implementation boundary.

Run `bash scripts/agent/setup-tools.sh --help` to inspect the zero-key setup path. The optional gbrain MCP launcher refuses to start without a configured embedding provider and reports how to configure local Ollama.

The full workspace install provides the pinned Effect diagnostic binary in
`tools/effect-tsgo`. Run `pnpm run typecheck:effect` from the repository root.

OptimizeXP native captures persist the replay command's exit code, mark nonzero runs degraded, and promote only media created or changed by that command; a stale or generated image/video alone is not successful evidence.

The `verify-*` checks under `.agents/skills/` pair implementation tests with TLA+
models and, where applicable, mathematical proofs of abstractions. See the
[state-machine verification index](../reference/state-machines.md) for covered behavior,
the audit queue, assumptions, and `pnpm run verify:state-machines`. Agents find
them through one `formal-verification` skill, whose index maps covered code to
each check; one listed skill found the right check in 85% of eval runs against
75% for 86 separately listed skills. These checks
do not by themselves prove implementation refinement or external effects. The
budget-routing Z3 proof treats settled cost above the reserved hold as outside
its inductive cap, aligned with truthful overrun recording at confirmation.
A check that tests a scratch copy of root scripts takes the files to copy from
`requiredClosure` in `scripts/lib/required-closure.mts`, which follows the
imports, so a new import needs no list edited in the check.

The `verify-broker-budget-authority` check's BrokerBudget model keeps unused-release evidence and final settlement evidence mutually exclusive, so a reservation cannot be claimed after unused evidence is recorded, cannot carry both evidence kinds, and cannot be released once final evidence exists.

Generated command tests use the caller's environment. For pnpm scripts, select the checkout's pinned pnpm version and a writable package store.

Agent post-tool hooks run `scripts/agent/source-policy.mts` against the worktree and, when available, `origin/main`. The hook requires the repository dependencies to be installed and runs under the [pinned Node](mise.md#entrypoints-that-start-lanes). A nested git checkout under the worktree, such as an isolated agent worktree in `.claude/worktrees/`, is a separate repository: git lists it as one directory entry, and the guard skips it instead of reading it as a file.

Project exploration and generation, capture, doctor, initialization, surveys, evidence posting, and review workflows check their implicit `.optimizexp` write scopes for links and other unsafe entries. Evidence posting validates all scenario files before posting any comment, including in dry runs, and formats paths and transcripts as literal evidence. It refers to videos and larger files by their committed paths; it does not upload or compress them. When a feature ID exists in multiple projects, select one with `--project` before posting. These checks assume paths stay stable during the operation; explicitly selected output destinations and commands the operator asks the harness to run remain the operator's responsibility.

Explore can opt into `--primary-bin-only` when a package has other executables that the catalog cannot assess. Its output and doctor report identify the narrower scope, and catalog validation rejects other surfaces. Doctor repair creates missing maps and catalogs without running binaries; it reports malformed saved records and preserves existing observations and catalogs for inspection. Doctor check, repair, and snapshot all apply an explicitly supplied surface confirmation to their reports.

Feature planning and scaffolding preserve existing drafts unless `--force` is given. Catalog generation plans pending drafts before requiring their rubber-duck review; `--force-low-quality` explicitly permits an unreviewed scaffold. Project catalog commands run in the selected project. Evidence posting reports failure if any requested comment fails, and named missing features fail validation.

Capture records the command's selected working directory and respects the caller's tool path. Artifact validation compares the manifest, metadata and current file digest; pending evidence may be posted for review, but only an accepted, matching review can support scoring.

CLI output is bounded to 8 MiB per stream; truncated or interrupted captures are marked degraded and cannot support a complete review. A deliberate negative review revokes acceptance, while invalid inputs and artifact mismatches leave the previous review intact. Terminal replay uses recorded event times and safely embeds captured output.

> **Note:** this is *tooling* config, not part of the HoBo product. It was added on request to make the agents productive in this repo.

The [default dev container](../../.devcontainer/devcontainer.json) installs **mise** (pinned Node, pnpm, cue, betterleaks, turbo from [`../../mise.toml`](../../mise.toml)) on a **digest-pinned** Node 24 Bookworm base (see
[`.devcontainer/Dockerfile`](../../.devcontainer/Dockerfile)), plus GitHub CLI, Docker in Docker, native Actions runner dependencies and pinned act. Personal dotfiles install via [`../../scripts/dev/bootstrap.sh`](../../scripts/dev/bootstrap.sh) (see [`dev-env/mise.md`](mise.md)).

The local CI runner controller and its `HOBO_CI_LOCAL_*` settings are gone. To
run CI work on a development machine, enroll it as a `PERSONAL` fleet device
and run `hobo fleet run` (the [fleet quick start](../runbooks/fleet/quick-start.md)); only HoBo's reserved JIT runners use
`hobo`.

## Cursor Cloud T3 Code bootstrap

HoBo cloud agents must do implementation work through **T3 Code** (grok-build and related providers). If bot babysit bootstrap fails while the bot store is mounted, stop and fix vendor/auth — do not code through another harness.

[`.cursor/install.sh`](../../.cursor/install.sh) treats `/cursor/stores/bot/t3-babysit` as mounted only when that path is a directory (`cursor_bot_store_mounted`). Two contexts:

**Image build / install (store not mounted).** Cursor Cloud builds [`.cursor/Dockerfile`](../../.cursor/Dockerfile) before the agent store is attached, then runs `install`. The bot store is absent, so a missing `bootstrap.sh` is not a failure. The script logs that it is on the image-build path and skips t3-babysit bootstrap. It installs the T3 **runtime** from the prefetched tarball at `~/vendor-cache/v0.1.15/` (`t3-0.1.15-linux-x64.tar.gz` on x86_64, `t3-0.1.15-linux-arm64.tar.gz` on aarch64), checks sha256 against the Dockerfile pins (x64 `ea80913cdfb6c823614cac110dc86b32dc7a9fb3369cedacea029ef08414e7a4`, arm64 `e7dc5bb8d5fd0059fbca314810fd12e5e42b65f4222514059e6cd1b8c4670015`), and seeds `~/.t3/runtime/versions/0.1.15` (`.install-complete` plus a working `t3` binary, same layout as the bot `seed_t3_runtime_from_vendor`). The npm package `t3@0.1.15` is installed to `~/.local` when the vendor `t3-0.1.15.tgz` is not in the image, so `t3` 0.1.15 is on `PATH`. A missing tarball, sha256 mismatch, seed failure, or CLI install failure exits non-zero. Skipping bootstrap itself does not. No health-check runs here: auth and the babysit scripts live on the store mount.

**Agent runtime (store mounted).** The directory exists, so install fails closed. `bootstrap.sh` must be present and executable; otherwise install exits 1. After mise, dependency, and sjq steps, `bootstrap.sh --install-only` must succeed. That path installs the pinned T3 CLI/runtime from the bot vendor cache (`vendor/t3-0.1.15.tgz` plus the host-arch runtime under `~/vendor-cache/v0.1.15/`, verified against `/cursor/stores/bot/t3-babysit/vendor/MANIFEST.json`), seeds Grok/Muse/OpenCode auth when configured, and runs `health-check.sh` (runtime layout, grok-build auth, and a trivial grok thread round-trip). A bootstrap failure exits 1. The babysit daemon is not started.

The Dockerfile prefetches the verified runtime tarball for Docker `TARGETARCH` (`amd64` or `arm64`) into the image layer and fails the build on any other architecture, because the agent store mount cannot hold the full release artifact.

Run `node --experimental-strip-types --test scripts/test/cursor-bootstrap.test.ts` to check both supported image architectures, missing or corrupt archives, and mounted-store bootstrap failures. The test uses temporary fixtures and does not require a real bot store.

## Completion review

The outcome-based completion rule in [`AGENTS.md`](../../AGENTS.md) applies to
every harness, including ones without hooks. It requires continued action when
essential work remains and a safe, authorized next step is available. It also
preserves explicit stops and scope changes, real approval and safety boundaries,
and honest reports of actual blockers.

[`scripts/agent/completion-hook.mts`](../../scripts/agent/completion-hook.mts)
reviews completed responses in Claude Code, Codex, Cursor, and Copilot. It runs
on Node's TypeScript type stripping, so the hooks need no Python. During
that review, an agent that identifies a safe, authorized next action records it
as ready before acting. A stop with that record still present requests another
continuation. The agent clears the record once no such action remains, the user
explicitly stops or changes scope, or a genuine external blocker prevents
further useful work. Status questions do not cancel an active task.

A human status message resets the retry allowance without erasing ready work.
The prompt hook recognizes common, explicit English requests to stop the whole
task or an activity such as monitoring PRs, clears the record, and allows the
response without forcing a continuation. Negated, quoted, and deferred stop
phrases retain the record. It handles these phrases conservatively: ambiguous
wording and scope changes
still require the agent to follow the human's instructions and clear an obsolete
record. An interruption or Cursor abort clears pending state; a Cursor error
preserves ready work for a later turn.

A ready record can cause three additional reviews followed by one final
continuation asking the agent to report unresolved work. After repeated stops
without progress, the guard pauses automatic continuation and retains the
record; a new human message resets the allowance. This circuit breaker does not
mean the task is complete. Host-specific limits may apply, and some hosts may
not display the final hook warning.

Cursor uses native `beforeSubmitPrompt` and `stop` events and a
per-conversation counter; its imported Claude handler is skipped to avoid
duplicate reviews. Claude Code and Codex use `UserPromptSubmit` and `Stop`;
Codex also handles `Interrupt`. Copilot uses `userPromptSubmitted` and
`agentStop`. Codex requires project-hook trust and review through `/hooks`.

The record is an empty, session-scoped file named by a hash under the OS
temporary directory; it contains no task text. The hook reads the current
prompt to recognize explicit stops but does not store it or inspect transcripts.
Its update command carries the hook's state directory so a different shell
temporary directory cannot silently write elsewhere. Hook events for the same
session must share that state directory. Updates fail visibly if it is
unavailable. If state storage is unavailable, the initial review is still
requested when the harness identifies a first stop; later stops are allowed and
a warning is emitted where the harness supports it. Events without a usable
session identity fall back to one review.

The guard enforces a recorded ready action, but it is not an independent proof
of completion: an agent can fail to record an action or clear the record
incorrectly. The review asks the agent to act on evidence and never to clear the
record merely to end a turn. The hook does not call a model or use the network.
It adds a continuation to reviewed responses, including simple answers.

Every configured hook, including Copilot's on Windows, runs the script with
`node --experimental-strip-types`.
Other harnesses can pass compatible prompt and stop events as JSON on standard
input and use the returned `decision` and `reason`, or adapt Cursor's
`followup_message` format. A compatible harness needs a reliable continuation
marker and session identifier.

## Owner session and pull request guardrails

The pre-tool hook [`scripts/agent/secret-policy.mts`](../../scripts/agent/secret-policy.mts),
wired the same way in Claude Code, Codex, Cursor, Gemini and Copilot, also applies
[`scripts/agent/session-policy.mts`](../../scripts/agent/session-policy.mts):

- It refuses a shell command that stops HoBo's MCP server or owner page
  driver: `kill`, `pkill`, `killall` or `taskkill` aimed at `hobo-mcp`,
  `hobo mcp`, `hobo.js mcp` or the owner page, including through `pgrep … |
  xargs kill`, and `pkill`/`killall` of every `node` process. The
  server keeps an open owner form and the owner's answer only in memory, so
  no file says whether a form is open; the hook therefore refuses these
  commands outright and tells the agent to let the form finish.
  A `kill <pid>` with a bare number cannot be attributed and is not refused.
- It records pull request creation (the GitHub MCP `create_pull_request`
  tool, `gh pr create`, and `gh api …/pulls` with `POST` or `-f`/`-F`
  fields) without limiting the number of open pull requests. A session is the head branch without its last `-<suffix>`
  (`claude/<slug>-<id>-grounding` belongs to `claude/<slug>-<id>`). The hook
  records each creation offline in
  `$(git rev-parse --git-common-dir)/hobo-agent/pull-requests.json`, shared
  by every worktree, and an entry clears once its head commit is on
  `origin/main` after a fetch, or once merging that head into `origin/main`
  would change nothing, as after a squash merge. Recreating a pull request for the same head is
  allowed. Each workstream is one package layer or one repository-only change. Land dependencies first.
- It refuses unfiltered repo-wide test and verification sweeps (`pnpm test`,
  `pnpm run test:unit`, `pnpm run test:all`, `pnpm run check:all`,
  `pnpm run verify:full`, `pnpm run verify:extended`, `pnpm run validate:final`,
  `mise run test:unit`, unfiltered `turbo run test`, unfiltered
  `turbo run build test`, and unfiltered root `vitest run`) so agents run
  only tests related to their changes (`pnpm --filter <pkg> exec vitest run <file>`,
  `pnpm --filter <pkg> test`, `pnpm exec turbo run test --filter=./packages/internal/<family>/<member>`,
  `pnpm run test:changed`, `pnpm run test:affected`, or
  `pnpm run agent:check -- --staged`). Prefixing the command with
  `HOBO_ALLOW_BROAD_TESTS=1` opts in when the user explicitly requests a full
  sweep. During an in-progress merge (`MERGE_HEAD`), `scripts/dev/run-relevant-checks.ts --staged`
  also intersects staged diffs across merge parents (`scripts/lib/staged-merge-files.mts`)
  so merging `origin/main` checks only conflict-resolved or merge-introduced files
  instead of unrelated upstream commits.
- It refuses running the toolchains HoBo replaced: TypeScript through `tsx`
  (`tsx <file>`, `npx`/`pnpm exec`/`pnpm dlx`/`mise exec` `tsx`, and `node`
  with `--import`, `--loader` or `-r` `tsx`, including through
  `NODE_OPTIONS`), and Cloudflare through `wrangler`. The refusal names the
  replacement: `node --experimental-strip-types` to run TypeScript, tsrs to
  type-check it, and Cloudflare's `cf` CLI. Package scripts that still start
  `tsx` internally are not refused; heredoc bodies and search commands that
  only mention the names are not refused either. Commands split into
  statements at `;`, `|`, `&` and newlines outside quotes only, so a quoted
  pattern such as `grep -E 'jsx|tsx'` stays one statement. The broad-test-sweep
  refusal recommends the same native strip-types invocation, so no refusal
  message names a refused command as its remedy.

[`scripts/test/agent-session-policy.test.ts`](../../scripts/test/agent-session-policy.test.ts)
and [`scripts/test/staged-merge-files.test.ts`](../../scripts/test/staged-merge-files.test.ts)
cover each refusal, the allowed cases, merge-commit scoping, and the ledger.

A second Stop hook, [`scripts/agent/owner-ask-hook.mts`](../../scripts/agent/owner-ask-hook.mts),
runs beside the completion review in Claude Code (`Stop`), Codex (`Stop`),
Cursor (`stop`) and Copilot (`agentStop`). It blocks ending a turn whose final
assistant message asks the owner to sign in again, re-submit a form, or test
by hand, and tells the agent to verify the result itself. The phrases are the
exported `OWNER_RETEST_PHRASES`; text in code spans, code blocks and quotes is
ignored. The ask is allowed only when the transcript shows, after the human's
latest message, an owner-session result with status `sign-in-needed` and a
`reason`. The hook reads the harness's `last_assistant_message`, or else the
last assistant text in `transcript_path`; it calls no model and no network,
and allows the stop when neither is available.
[`scripts/test/agent-owner-ask-hook.test.ts`](../../scripts/test/agent-owner-ask-hook.test.ts)
covers the phrases, the exception and each harness's answer.

## Product implementation guardrails

Agents implementing HoBo code must follow the canonical architecture rules in [`../../AGENTS.md`](../../AGENTS.md): every service boundary is pinned by PACT contracts; records, messages, data shapes, and objects are defined in protobuf with CUE constraints; runtime code parses into derived types instead of validating broad values in place; and flows use CQRS, event stores, materialized views, and actors. Actors consume commands, emit events, and coordinate durable state. Query paths use rx-style projections with cached current snapshots and persisted historical snapshots in a read store.

The fail-fast check is `pnpm run architecture:guard` (`architecture:guard:staged` when the pre-commit gate selects it). It scans changed `packages/`, `apps/`, and `tools/` implementation packages for PACT, protobuf, CUE, parse-don't-validate, and event-architecture evidence before the slower test and CI gates run. Evidence comes only from code, read with the TypeScript scanner so comments, strings, template text, and regex literals never count; Markdown prose and build output (`dist/`, `.turbo/`) are ignored. A package that takes raw input (`unknown`, `JSON.parse`, `.json()`) must declare its own parse or decode function, method, or const, or a branded or derived type (`& { readonly __brand }`, `Brand<>`, `unique symbol`, `z.infer<>`, `Schema.Type<>`); calls to `parseInt`, `Date.parse`, `TextDecoder`, zod `.parse`, and similar built-in or library parsers do not count. A package that names an event store must declare an event or command type and a read side named as a projection, materialized view, read model, fold, reducer, or snapshot store. A hand-written interface or object-literal type alias (`type X = {`) that shares a name with one of its package's protobuf messages fails, either exactly (`parallel-proto-type`) or once the message's `Record` or `EventData` suffix is removed (`parallel-proto-record-type`), unless a bare `domain-view:` or `parallel-type-allowed:` marker sits above it. Known gaps are listed per check in [`../../scripts/checks/architecture-guardrails-baseline.json`](../../scripts/checks/architecture-guardrails-baseline.json), which may only shrink: every run evaluates each listed package and fails with `missing-baseline-root` when it no longer has implementation files, `stale-guardrail-baseline` when its check now passes, and `invalid-guardrail-baseline` when the file is not valid JSON mapping known check codes to package roots.

The full compatibility gate is `pnpm run validate:final`, which runs standards and the same `test:unit` graph as `check:all`. [`../../scripts/dev/run-unit-tests.ts`](../../scripts/dev/run-unit-tests.ts) asks turbo for exactly the root `test/` Vitest set: four root shards selected by stable path hash. It does not run production `packages/**` suites (Workspace tests owns them) or `scripts/test/` (`test:scripts` owns them). Every shard uses [`../../scripts/dev/run-tests.ts`](../../scripts/dev/run-tests.ts) with the canonical root settings, and a shared turbo dependency supplies the builds the root tests import. A category with no test file fails the run. A run limited to changed files (`--files-from`) passes when none of the category's tests changed; [`../../scripts/lib/test-request.mts`](../../scripts/lib/test-request.mts) gives the two outcomes different types, and only a request built from changed files can end in the passing one. `scripts/test/test-request.test.ts` covers both. The runner identifies `node:test` imports from parsed source, so quoted fixtures do not change which test runner executes a file. The coverage guard requires exact set equality, rejecting missing, extra, and duplicate files. It reads turbo's `--dry=json` plan of those tasks with a 512 MiB buffer, since the plan exceeds 120 MiB on the full workspace. Turbo parallelism follows `HOBO_TURBO_CONCURRENCY` (default `100%`, taken only when the variable is unset or empty; a value with surrounding whitespace is refused with the variable named): `turboConcurrency()` in [`../../scripts/lib/turbo-concurrency.ts`](../../scripts/lib/turbo-concurrency.ts) returns that value, so a caller can bind it in its own argument array as `--concurrency=${turboConcurrency()}`, and `turboConcurrencyArg()` returns the bound argument; root runners honor `HOBO_TEST_MAX_WORKERS`, then `HOBO_RELEVANT_CHECK_CONCURRENCY` (default `4`). Package-scoped runs stay on `pnpm exec turbo run test --filter=./<workspace>`.

Agent edit loops should not use Node test suites for discovery or broad diagnostics. Use `pnpm run search <text>` for exact indexed search, `pnpm run search:structure --filter <rule>` or `pnpm exec ast-grep run -p <pattern> -l ts` for AST search, then the narrowest compatible test command: `pnpm run test:smoke <file>` when Bun can run it, `pnpm run test:file <file>` or `pnpm run test:name <name> <file>` for normal local feedback, `HOBO_CHECK_BASE=origin/main pnpm run test:changed` for changed-scope validation, and `pnpm run validate:final` only after implementation is complete. `scripts/dev/run-tests.ts` refuses broad agent edit-loop categories when `CI_AGENT`, `CODEX`, `CLAUDECODE`, or `CURSOR_AGENT` is set unless `--final` is passed, and `scripts/dev/run-relevant-checks.ts` refuses broad root unit/contract scripts unless the caller explicitly passes `--final` or `--all`. Root `pnpm run lint:code` runs the cached `biome check` over the whole repository; keep every tree lint- and format-clean.

Tests run on Vitest 5. Vitest 5 does not look for a config in parent directories, so each package with no `vitest.config.ts` of its own passes the root config in its `test` script (`vitest run --config ../../../vitest.config.ts`). A test process must load one copy of `vitest`, because Vitest 5 keeps its runner and `expect` state inside that package. The root `pnpm.overrides` for `@types/node` and `yaml`, and a single esbuild line, keep pnpm from creating a separate copy per peer combination. After a dependency change, `grep -cE "^  vitest@5\.1\.2\(" pnpm-lock.yaml` should still print 1. Vitest 5 caches transformed modules on disk by default and reads `fsModuleCache` as a top-level `test` option, so no config sets `experimental.fsModuleCache`; under `defineConfig` that old key fails `typecheck:skills`. A package that arrives from main with a Vitest 4 range, as `@hobo/data-wasm-sqlite` did, moves to `^5.1.2` in the merge, so no `vitest@4` entry stays in the lockfile. The distribution builder pins runtime imports to the installed versions. Stryker's Vitest runner must be 10.1.1 or later under Vitest 5: 10.0.0 ran each mutant with no tests and reported it as survived. The cd mutation lane (`pnpm run test:mutation:cd`, settings in `test/mutation/stryker.cd.json`) runs in place, because in Stryker's sandbox the `@hobo/*` packages resolve to the original checkout while relative imports resolve to the sandbox copy, and the placement determinism test then fails the dry run. `disableTypeChecks` is off so only the mutated files change, static mutants are skipped, and results are kept in `reports/mutation/cd-incremental.json`, so a rerun tests only mutants whose code or tests changed. Its Vitest config leaves out the CUE agreement tests and the resolver-component conformance, pact and wit-and-build files: a run without bail showed that every mutant they kill is also killed by a unit test. The lane keeps each Vitest worker and the modules it loaded between mutants instead of starting a new worker for every mutant. Two pnpm patches (`patches/`, which every sparse CI and release checkout includes, since `pnpm install` reads them) make that work: Vitest keeps an idle `isolate: false` worker when `HOBO_VITEST_KEEP_IDLE_WORKERS=1`, and Stryker's Vitest runner passes each mutant's test filter on the run instead of on the worker's config, and stops a mutant's run at its first failing test inside the worker, because Vitest's own bail cancels the run and waits for the worker to exit. A mutant then costs its tests' time, not a worker start: the whole lane went from 400 s to 120 s on four CPUs with the same results. `HOBO_MUTATION_SHARD=1`, `2` or `3` runs a third of the lane in under a minute on four CPUs, with its own incremental file; two shards must not run at the same time in one checkout, because the lane edits files in place. `HOBO_MUTATION_TYPECHECK=1` adds a type checker over `test/mutation/tsconfig.cd.json`, which rejects a mutant that does not compile before any test runs, so a value typed as a literal union, such as an `EventStoreErrorCode` instead of a `string`, removes its mutants from the lane rather than leaving them to survive. The checker is `test/mutation/tsrs-checker.mts`, a Stryker checker plugin that type-checks up to 64 mutants in one `tsrs` run: it copies the program's sources, before Stryker instruments them in place, to `.stryker-tmp/tsrs-<pid>/` with each package's `package.json` and a link to its `node_modules`, writes each mutant into its own copy of the mutated file and of every file that imports it, and maps each error back to its mutant by file name. Nothing is written beside the real sources, so a checker that Stryker kills cannot leave files a build picks up; the next run deletes mirrors whose process is gone. On all three shards it rejects exactly the mutants Stryker's TypeScript checker rejects, and a shard with it takes 33 to 38 s on four CPUs, against 137 to 202 s with Stryker's checker and about the same as with no checker; `HOBO_MUTATION_TYPECHECK=typescript` still selects Stryker's checker for comparison. The CI lane still runs the checker only daily, because removing type-invalid mutants lowers shard 2's score below the lane's break threshold of 60. Later runs reuse the checker's results for unchanged code through the incremental file. In CI, the advisory `cd-mutation` lane (`scripts/ci/lanes/cd-mutation.*`) runs its three shards one after another in a lane bucket on pull requests that change the lane's modules, tests or config, and daily on main with the checker. A Stryker failure prints a warning and the lane still passes, so it is not part of the PR impact gate.

`pnpm run test:coverage` measures the whole workspace in one Vitest run, in
process forks like the root config. It collects the `test/` suites of every
workspace, their `contracts/` Pact suites, the suites beside app sources, the
example suites and the root `test/` files. It leaves out live tests, real-service
tests, the deep tier and the files that run on `node:test`. A per-package floor in `vitest.coverage.config.ts` only
applies while its glob matches files, so move the glob when a package moves.
Each test file starts in the folder of the package that owns it, as it does under
that package's own config, and every `@hobo/*` module, subpaths included,
resolves to its source, so a class is loaded once and its coverage is counted.
The root `#hobo/*` spellings resolve to the same files: a fixture that set state
through a built copy would leave the source copy under test without it.
`scripts/test/root-imports.test.ts` compares both spellings of every root import.
The nightly [coverage workflow](../ci/lanes.md) runs it with `--shard`, where a run writes a blob
report and checks no floor, and then checks the floors with `--merge-reports`.

`pnpm run lint:test-deps` (`scripts/checks/test-workspace-deps.mts`) reports a test that imports a workspace package its own package does not declare. It reads the tracked files with `git ls-files`, including those in checked-out submodules. Its git calls drop the repository-locating `GIT_*` variables that git exports to hooks, so a pre-commit run lists each submodule's own index, not the superproject's. `agent:check` selects it whenever a source or manifest under `packages/`, `apps/`, `tools/` or `examples/`, the workspace list, the ts-autocode submodule, Turbo or TypeScript configuration, the runtime reach registry or the checker itself changes, so a test that adds an undeclared reach fails in the pull request that adds it rather than in the next repo-wide run; its stored verdict is keyed by every tracked file, so a changed test file is always checked again.

Script tests pass every input a function would otherwise default from the environment, such as a GitHub token. CI runners and cloud sessions set `GITHUB_TOKEN`, so a test that relies on it being unset passes only on some machines.

Local selection follows imports through workspace `src/bin/*.ts` entrypoints. A test in that workspace that names the source path or the corresponding `dist/bin/*.js` path (including joined path segments) also runs when the entrypoint is affected. Keep subprocess paths explicit so selection works before a build. The CLI HTTPS and SQLite test runs under its own `vitest.ci-e2e.config.ts` because the default suite excludes it.

`pnpm run test:changed` selects test files from the working tree's changes (or `--staged`, or `--base=<ref>` / `HOBO_CHECK_BASE`). During an in-progress merge, `--staged` lists only paths that differ from every parent, the same set `agent:check` uses, so an upstream-only root input such as `mise.toml` does not select every workspace. [`scripts/dev/test-selection.mts`](../../scripts/dev/test-selection.mts) plans the run and the [Sovra](https://www.npmjs.com/package/sovra) import graph answers which tests a change reaches. A `src/` edit is also traced through its `dist/` counterpart, so dependent packages that import the built output are selected too. Each package runs only its selected files, with its own `test` script's flags and exclusions. A package runs whole in these cases:

- one of its non-code inputs changes: manifest, Vitest config, a file its Vitest config imports, test setup or data files;
- a file in it is deleted;
- its `test` script is not a plain `vitest run`;
- it has a `posttest` script, or a `pretest` script other than ensure-built, because a subset run would skip them.

A test whose own imports Sovra cannot resolve (a dynamic template-literal `import()`, or a module that is not installed) runs whenever its package changes. A root or document change selects the root tests (`scripts/`, `test/`) that name the file: by its path for a document inside a package, by its file name otherwise. Repository-wide inputs (lockfile, root configs, `test/setup/`) affect every workspace. They run `turbo run test --affected` only when `HOBO_ALLOW_BROAD_TESTS=1` or `CI` is set; otherwise only the changed workspaces' suites run. A platform without a Sovra binding falls back the same way. `--explain` prints the plan without running it and `--json` prints it as JSON. When `pnpm-lock.yaml` is newer than the Vitest module cache in `node_modules/.vitest-cache`, the command clears that cache once before it starts the runs. Vitest otherwise clears it from the first run that notices the change, while the others are reading it. `pnpm run agent:check` uses the same selection for workspace tests, and runs it when a workspace's source, tests, manifest, `tsconfig`, or `vitest.config.ts` / `vite.config.ts` changes. `pnpm run test:watch` starts one `vitest watch` per selected package, plus `turbo watch build` for the packages whose `dist/` the selection crosses, so later edits rerun through Vitest's own module graph.

## The tools

### superpowers — `obra/Superpowers` (MIT)
A **plugin** (skills library + methodology), v6.0.3, from the `obra/superpowers-marketplace`. Adds a structured development workflow — **brainstorming** (design refinement via questions), **writing-plans**, **test-driven-development**, **systematic-debugging**, **subagent-driven-development**, **requesting/receiving-code-review**, **using-git-worktrees**, **verification-before-completion**, **dispatching-parallel-agents**, **finishing-a-development-branch**, `using-superpowers`, `writing-skills` (14 skills total). **No API keys** (optional `SUPERPOWERS_DISABLE_TELEMETRY=1`). A `SessionStart` hook loads the skills, so **enable, then start a fresh session**.
- **Install (per agent):** Claude Code is wired repo-portably via [`../../.claude/settings.json`](../../.claude/settings.json) (`extraKnownMarketplaces` + `enabledPlugins`) — opening the repo auto-enables it. Codex / Copilot install per-machine: `<agent> plugin marketplace add obra/superpowers-marketplace && <agent> plugin install superpowers@superpowers-marketplace` (the setup script runs these when those CLIs are present). Unlike the skills tools, this is a **global plugin**, not committed skill files.

### mattpocock/skills — `mattpocock/skills` (MIT)
A checked-in collection of engineering skills lives in `.claude/skills/` and `.agents/skills/`. The skills cover domain modeling, code structure, diagnosis, testing, and implementation while following the common repository policy. They require no API keys. Keep planning and design documents in HoBo Linear or another authorized external tool. The `triage` skill records rejected requests in Linear and searches Linear for earlier rejections, instead of keeping an `.out-of-scope/` folder in the repository.

### impeccable — `pbakaus/impeccable` (Apache-2.0)
A **design skill** for AI harnesses (npm `impeccable`, homepage
[impeccable.style](https://impeccable.style)). The checked-in skill supports
visual review and implementation across Claude Code, Codex, Cursor, and Copilot.
**Standing duty on visual work** (TUI, dashboard, Evidence and `apps/site/`): run
`critique` then `audit` (and `polish` on P0/P1) and `pnpm run design:lint`
without being asked. `design:lint` invokes `scripts/checks/visual-tokens.mts`;
the root `test/visual-tokens.test.ts` suite pins that wiring. Rendered-surface
design lint lives beside each owning package:
`apps/mcp/test/secret-capture-design-lint.test.ts`,
`packages/internal/ui/connect/test/connect-ui-design-lint.test.ts`, and
`packages/internal/observability/status-page/test/status-page-design-lint.test.ts`. See `AGENTS.md`
“Visual quality”.

Its context command uses existing source and does not contact the network. The
image generator and concept-seed helper make network requests only when
explicitly invoked. The common source-policy hooks apply to every harness.
Surface-brief and critique-file writers reject writes; visual work uses the
implemented styles and components instead. New-work, typeset and visualize treat the
implemented source as the visual authority: they keep comps temporary unless
requested as deliverables and record no direction contract, approval record,
prompt sidecar or `DESIGN.md`. Do not invoke commands that write
planning or design documents into the repository.

Live preview sessions recover browser checkpoints after a reload or when local
browser storage is missing, provided the live server is still running. Browser
checkpoints and publication progress are tracked independently.

Without `--port`, the live server listens on the first free port from 8400 and
keeps it, so servers for several projects can start at the same moment.
`--background` fails at once when its server exits before it is ready. Repository
tests start one with `startLiveServer` in `scripts/test/support/live-server.mts`,
which waits for the server to say it is ready and reports its output if it exits.
An explicit `--port=<number>` must be free or startup fails. Keep this behavior
when updating the vendored server. The test in
`scripts/test/impeccable-live-server-ports.test.ts` starts all four copies together.

- **Hooks (ON by default):** the install writes `PostToolUse` manifests to
  `.codex/hooks.json`, `.cursor/hooks.json` and `.github/hooks/`, which run the
  design detector after **every** `Edit`/`Write`/`apply_patch`. Each is guarded
  (`[ ! -f <script> ] || node <script>`) so it no-ops when the skill is absent.
  Claude Code does not install the impeccable visual hook; its repository
  settings include the shared source-policy hook. The Codex, Cursor, and
  Copilot hook manifests also run the same source-policy guard after edits.
- **Install:** `npx impeccable install` from the repo root; it auto-detects
  harnesses and compiles **per harness** into `.claude`, `.agents`, `.cursor`
  and `.github`. `npx impeccable check` reports drift, `npx impeccable update`
  applies it. Committed, like the other skills. Upstream installs or updates can
  replace repository-specific skill rules. Check those rules and run the agent
  policy tests after updating the skill.
- **Mirror-gate exemption:** impeccable is listed in `VENDORED_SKILLS` in
  [`../../scripts/agent/check-skill-mirrors.ts`](../../scripts/agent/check-skill-mirrors.ts). Skills
  this repo authors live once in `.agents/skills` with `.claude/skills/<name>`
  symlinked to them; impeccable deliberately writes different files per harness
  (command prefix, provider id, Codex-only `agents/*.toml`), so it stays a real
  directory in each tree. Identical detector, live editor and browser assets link
  to `.agents/skills/impeccable`. Keep the Node entry points and provider settings
  in each harness so relative imports use the correct command prefix. Recheck
  shared links after an upstream update.

### Higgsfield MCP — `mcp.higgsfield.ai` (hosted, official)
The **official hosted** MCP connector for Higgsfield AI image/video generation
(30+ models). Registered in [`../../.mcp.json`](../../.mcp.json) as an HTTP server at
`https://mcp.higgsfield.ai/mcp`.
- **Auth:** account **OAuth**, not an API key — **no credential is stored in
  this repo**. Sign in via `/mcp` in Claude Code.
- **Approval:** project-scoped MCP servers start as *pending approval*; a human
  must approve the server before it can be used. That is deliberate and cannot
  be done on your behalf.
- **Risk:** generation requests and any prompt content are sent to Higgsfield.
  Treat it like the other network-egress tools in this table.

### HoBo relay MCP — `hobo-relay` (hosted)

Every harness's repo-level config registers `hobo-relay`, an HTTP MCP server at
HoBo's general relay, `relay.origin` in [`.hobo/hobo.json`](../../.hobo/hobo.json),
plus `/mcp` (today `https://hobo-ci.vercel.app/mcp`, the production origin the
HoBo CD pipeline deploys the relay to): `.mcp.json` (Claude Code),
`.cursor/mcp.json` (Cursor), `.vscode/mcp.json` (VS Code and GitHub Copilot)
and `.codex/config.toml` (Codex). The client signs the owner in once through
the relay's standard MCP OAuth flow and keeps the relay-issued tokens itself,
so the session lives with the relay and the client, not with one agent session,
and no pasted token is involved. `node scripts/ci/harness-mcp.mts`
rewrites the four entries from `.hobo/hobo.json` and `--check` fails when any of
them points elsewhere; `scripts/test/harness-mcp.test.ts` runs that check. The
local `hobo` server stays registered beside it for the CLI verbs.

### higgsfield-auth — repo-local skill
Mints and rotates the Higgsfield MCP token. **The standard OAuth flow cannot
complete here**: Higgsfield chooses between two flows `client_capability_based`,
Claude Code is listed under `authorization_code_pkce`, and that path needs
`http://localhost:<port>/callback` pre-registered with their Clerk tenant — it
is not, so `clerk.higgsfield.ai` *and* Higgsfield's own `/oauth2/authorize`
proxy both reject it with `redirect_uri does not match…`. Running `/mcp`
reproduces the error rather than fixing it.

The skill uses their **`device_code`** flow instead (endpoints published in no
`.well-known` path — only in the service's OpenAPI doc) and installs the result
as a plain `Authorization: Bearer` header.

```sh
node .claude/skills/higgsfield-auth/scripts/hf-auth.mjs ensure   # refresh only if needed
node .claude/skills/higgsfield-auth/scripts/hf-auth.mjs status   # 0 healthy / 2 due / 1 none
node .claude/skills/higgsfield-auth/scripts/hf-auth.mjs login    # device flow, needs the user
```

- **Access tokens last one hour**, refresh tokens 7 days — and each refresh
  rolls that window, so a running daemon makes one `login` effectively
  permanent. `ensure` refreshes if due *and* starts the background refresher.
- The daemon is **single-instance via an O_EXCL lock**, because two loops would
  consume each other's rotated tokens and break the chain. It logs to
  `~/.higgsfield/daemon.log` and exits rather than spinning when the refresh
  token is dead.
- The daemon **re-verifies its claim every iteration**, not just at startup, and
  exits when it has lost it. Claiming once is not enough: a machine suspended
  past the staleness window has already been taken over by whoever ran `start`
  on wake, and a heartbeat that silently no-ops would leave two loops consuming
  each other's rotated tokens. `stop` deliberately ignores the staleness filter,
  since "no daemon running" while one is running is the one answer it must never
  give.
- The lock holds a **uid and is heartbeated**, not just a pid. Pids are
  recycled, so a dead daemon's pid reappearing as an unrelated process would
  make `kill(pid, 0)` report it live forever and wedge `start` until a manual
  `stop`; `EPERM` did the same. A lock idle past 45 minutes is therefore
  abandoned regardless of its pid — safe, since a live holder never sleeps more
  than 15. Takeover is confirmed by re-reading the uid, so two starters
  recovering from the same abandoned lock cannot both claim it.
- **Refresh tokens rotate on every use** and the old one dies immediately.
  Never call `/refresh` with curl during a session — that consumes the stored
  token and the next `ensure` fails. The store is written atomically at `0600`,
  and the response is **merged over** it rather than replacing it: a refresh
  that returns no new `refresh_token` (the ordinary non-rotating shape) would
  otherwise erase the stored one and force an interactive login.
- Credentials live in `~/.higgsfield/token.json` and `~/.claude.json`, **never**
  in the committed `.mcp.json`.
- Restart Claude Code after `login` or a header-changing `refresh`.

### ponytail — `DietrichGebert/ponytail` (MIT)
A **minimalist-coding skill**: channels a senior dev who pushes the laziest solution that works — YAGNI (does this need to exist?), standard library before custom code, native platform features before dependencies, one line before fifty. Commands: `/ponytail [lite|full|ultra]`, `/ponytail-review` (review a diff for over-engineering), `/ponytail-audit` (whole-repo bloat scan), `/ponytail-debt` (harvest `ponytail:` shortcut comments into a ledger), `/ponytail-gain`, `/ponytail-help`. **No API keys; no third-party data transmission.** Installed (6 skills) to `.claude/skills/ponytail*` (Claude Code) and `.agents/skills/ponytail*` (Cursor + Codex).
- **Invocation-based here, not always-on.** Run `/ponytail` to activate it for a session. (Upstream also supports an always-on plugin install via `/plugin marketplace add DietrichGebert/ponytail` → `/plugin install ponytail@ponytail` in Claude Code; we use the skills route to keep it opt-in and committable.) Optional global config: `~/.config/ponytail/config.json` or `PONYTAIL_DEFAULT_MODE`.


### tgrep — `microsoft/tgrep` (MIT)
A **trigram-indexed grep** for fast exact/regex search in large local checkouts. It is a local binary with no keys and no data egress. Use `pnpm run search <pattern>` before tests or semantic search; it runs `tgrep` and falls back to `rg` when `tgrep` is not installed, passing your arguments through unchanged. The setup script installs it in the common/devcontainer layer when possible: existing `tgrep` wins; otherwise it tries a GitHub release download through `gh`, then `cargo install --git https://github.com/microsoft/tgrep.git --locked tgrep-cli`. It does not pipe an unpinned download into a shell or archive tool (`scripts/checks/pinned-downloads.mts`).

### ast-grep — `ast-grep/ast-grep` (MIT)
A **structural search and rewrite** tool for AST-shaped queries. The repo pins `@ast-grep/cli` as a dev dependency, allows its postinstall in `pnpm-workspace.yaml`, commits `tools/ast-grep/sgconfig.yml`, and exposes `pnpm run search:structure` for configured scans. Use ad hoc patterns with `pnpm exec ast-grep run -p '<pattern>' -l ts` when you do not need a committed rule. The devcontainer recommends the VS Code ast-grep extension.

### Serena — `oraios/serena` (MIT)
A **semantic-code MCP server**: it gives coding agents IDE-like symbol search, reference lookup, and safer symbol-aware edits/refactors through language servers. It is agent/harness agnostic because it speaks MCP; this repo exposes one shared launcher, [`../../scripts/agent/mcp-serena.sh`](../../scripts/agent/mcp-serena.sh) (fails closed with setup remediation when the binary is missing), which is opt-in: no committed MCP config starts it, because evals on Claude Sonnet 5.5 showed no gain and about 11% more cost per task. Add the wrapper to your own MCP config to use it. The launcher keeps runtime state under the gitignored checkout `.serena/runtime` and disables Serena's optional dashboard windows so read-only homes and port-restricted agent sandboxes can still start the stdio server; an explicit `SERENA_HOME` or trailing launcher arguments override those defaults. The setup script runs the idempotent `serena init` even when the binary is already installed. Codex gives local MCP servers 30 seconds to initialize because Serena's first project scan can exceed Codex's 10-second default. The Vitest agent-tooling test guards the launcher environment and dashboard flag; Protobuf, CUE, and PACT are not involved in this local shell boundary. No API keys. Serena may install/use language-server dependencies for the languages in the checkout.

### RTK — `rtk-ai/rtk` (Apache-2.0)
A **Rust Token Killer command proxy** that compresses noisy shell-command output before it reaches coding agents. It is local, uses no API keys, and supports direct use (`rtk git status`, `rtk pnpm test:file <file>`, `rtk gain`) plus hook initialization for Claude Code/Copilot (`rtk init -g`), Codex (`rtk init -g --codex`), and Cursor (`rtk init -g --agent cursor`). The setup script installs it in the common/devcontainer layer when possible (existing `rtk`, Homebrew, then Cargo; never an unpinned upstream install script) and initializes hooks only in the selected agent-specific layer.

### hobo — HoBo's own MCP server (this repo)

After the canonical text below changes, re-extract
`hobo-setup/references/agent-tooling.md` in the repo skill mirrors and portable
plugin so `agent-plugin:check` stays green.

`.mcp.json`, `.codex/config.toml`, and `.cursor/mcp.json` register the server from source without keys. The host must start the launcher within its intended trusted HoBo checkout: the launcher cannot identify which sibling checkout the host trusted. The Codex and Cursor launchers resolve that Git worktree root and refuse an ambiguous nested Git checkout. For a HoBo checkout nested inside another repository, configure the host to run `node --import ./scripts/lib/ts-loader.mts apps/cli/src/bin/hobo-mcp.ts` with its working directory set to the HoBo checkout's absolute root. Install the workspace dependencies before starting an agent session in a fresh checkout. The source launcher answers `initialize` at once, then runs `turbo run build --filter=@hobo/cli^...` before it loads the full server and answers `tools/list`: about a second when the build is cached, about two minutes cold. `.claude/settings.json` sets `MCP_TIMEOUT` to ten minutes so Claude Code waits for a cold build instead of listing no tools; `pnpm --filter @hobo/cli test:live` proves it against the installed Claude Code from an unbuilt worktree with an empty turbo cache. Codex loads the project configuration in a trusted project when the session starts. Registration alone does not establish that the host supports a private owner form. The server exposes the CLI verbs and secret capture used by the **hobo-deploy** skill. The SDK interoperability evaluation runs the store picker through the MCP client and Apps host bridge and checks that its private form calls reach HoBo without exposing store settings to the model. A frozen workspace install supplies the pinned SDK dependencies and the preview2 shim needed by componentized fixtures. `pnpm run eval:hand-off-transcript <transcript.jsonl>` audits an agent transcript without printing owner settings; it accepts transcript paths only and rejects operator flags that would weaken the audit.

`apps/agent-plugin/` is the portable Agent Plugins v1.0.0 plugin, not the monorepo checkout root. In a HoBo checkout, `pnpm run agent-plugin:build` bundles the MCP server with esbuild into the gitignored `apps/agent-plugin/bin/hobo-mcp.mjs`; outside GitHub Actions it requires `HOBO_AGENT_PLUGIN_LOCAL_BUILD=1`, a clean working tree (including untracked files outside gitignore), and a matching reviewed commit for non-publishing PR builds. `pnpm run agent-plugin:check` requires `HOBO_AGENT_PLUGIN_LOCAL_CHECK=1` outside CI, checks plugin conformance, skill sync, applies `@hobo/agent-skills` strict frontmatter rules to repo-owned skills (every `.agents/skills` directory with a `SKILL.md` that is not listed in `skills-lock.json`), and drifts against this `agent-tooling.md` extract (mirrored under `hobo-setup/references/agent-tooling.md` in the repo skill, Claude mirror, and portable plugin). On `refs/heads/main`, checks require the per-job `GITHUB_TOKEN` for the verification step and `pnpm run agent-plugin:check -- --verify-attestation`; attestation verification pins repository, workflow, ref, and GitHub OIDC issuer identity, and PR and merge-group bundles are marked non-publishing and never accepted as main provenance. CI validates the plugin in dedicated steps: PR and merge-group jobs run `agent-plugin:build` and unflagged `agent-plugin:check`, while main's `agent-plugin-provenance` job publishes bundle provenance and `main-gate`'s attestation step runs `agent-plugin:build` and `agent-plugin:check -- --verify-attestation` with the GitHub Actions job `GITHUB_TOKEN`; `check:all` and `verify:full` do not run the plugin check. Main-gate sparse checkout includes `plugins` so the main-gate checks can read plugin sources. See `apps/agent-plugin/README.md` for the plugin layout and usage.

Use the [HoBo setup skill](../../.agents/skills/hobo-setup/SKILL.md) to connect the
server and establish an owner-store session independently of a deployment.
The initial MCP handshake describes this separation; it does not itself
authenticate a store. For a linked worktree, Codex may check trust against the
primary checkout; its effective-configuration diagnostics identify a disabled
project layer and the checkout whose trust it requires.

If the active host has no HoBo tools, try its supported discovery or reload,
then diagnose the server independently. From the checkout root, the following
isolated test initializes HoBo and lists tools using the Cursor-registered
launcher and synthetic temporary state:

```sh
pnpm --filter @hobo/cli exec vitest run test/mcp-cold-start.test.ts -t 'serves MCP through the registered launcher from a nested directory'
```

This checks that launcher with synthetic state; it does not verify the active
host's registration or actual environment, or an owner session. A separate MCP
client may also perform authorized non-sensitive work when the host cannot
attach the server. Report which client worked and which connection or private
session step remains unverified; do not infer the cause of a missing host tool
without evidence.

Tool discovery does not require a store. When the owner asks to connect
a store or the operation requires one, start the store workflow by calling
**`choose_secret_store`** with the target project directory as `cwd` (no store
settings in its arguments). It reuses an established owner store session, or
asks the owner privately: through MCP form elicitation (a store picker, then
only that store's non-secret IDs) when the host declares
`capabilities.elicitation` form mode, or through HoBo's store picker widget
(`ui://hobo/store-choice`, whose app-only `submit_store_choice` the model does
not call) when the host renders MCP Apps; that tool accepts the answer only
with the picker's 10-minute ticket and only while the selection revision is
unchanged. A host with neither gets `secure-form-unavailable` (reason
`no-private-owner-form`); nothing is asked or saved. Without a verified, scoped
owner session for that project `cwd` and family, the tool refuses with
`secure-form-unavailable` (reason `owner-setup-unavailable`). The choice is
kept in that owner session, which reads an earlier choice from the owner's
locator outside the repository
(`~/.config/hobo/projects/<project>-<hash>/secret-store.json`), and HoBo then
signs in through the owner channel (the sign-in link inside a host form, the
Infisical session, 1Password or Bitwarden hand-offs) and keeps the store's
sign-in in the server's memory. The sign-in completes inside the call on a
remote box whose host shows form elicitation; elsewhere the result is
`sign-in-needed`. Every result the agent sees carries only a
status (`established`, `sign-in-needed` with a code, `shown`,
`decline`, `invalid`, `secure-form-unavailable`) and the store's name, never project or
vault IDs, hosts, or references. Once established, `store_owner_entries` asks the owner, in one private host form per entry, for the Hostinger entries and HoBo CI relay credential HoBo needs (`HOSTINGER_API_TOKEN`, `HOSTINGER_ARC_KUBECONFIG` as one base64 line, `HOBO_CI_ACCOUNT_TOKEN`) and writes each straight into the connected store; it keeps entries already there unless `replace: true`, and returns entry names only. Once established, `hobo cd` resolves
credential locators `owner://<NAME>` (`env://<NAME>` is refused) from that session's CD location (Infisical folder `/hobo-cd`), so provider resolvers such as Hostinger's get
`HOSTINGER_API_TOKEN` from the owner's store without the value reaching the
agent; `hobo ci fleet status|restart|start` (the `ci` tool with
`args: ["fleet", ...]`) reads the same `owner://HOSTINGER_API_TOKEN` to list and
power-cycle the CI fleet's Hostinger VPS, or, for an Infisical store without
that entry, calls Hostinger through Infisical Agent Vault: HoBo runs the
`infisical agent-vault proxy` itself on loopback for the owner's one Agent
Vault project whose `http` service covers `developers.hostinger.com` (the
signed-in identity must be an Agent Vault admin there or hold an access
bundle with the service), so the token stays in Agent Vault; it refuses with
`HOBO_CI_FLEET_CREDENTIAL_UNAVAILABLE` until one of the two is in place, and
with `HOBO_AGENT_VAULT_PROJECT_AMBIGUOUS` when the identity reaches several
Agent Vault projects;
`hobo ci fleet caches --plan|--apply|--status` (`args: ["fleet", "caches", ...]`)
reads the ARC cluster's kubeconfig as `owner://HOSTINGER_ARC_KUBECONFIG` the
same way to mount and prewarm the scale sets' node pnpm store and image cache;
`doctor` reports `ownerStoreSession` as `established` and the store's
name only. Re-run `choose_secret_store` with `reselect: true` to choose a
different store. Follow the **hobo-deploy** skill's privacy verification
before using any owner form.
When a handed-off `hobo ci up` or `hobo cd up` needs the store's own sign-in
(an Infisical access token, a 1Password Connect token, or Bitwarden's
personal API key), the `ci` or `cd` tool opens HoBo's secret capture form, or
refuses with a `HOBO_OWNER_CAPTURE name=<NAME> guide=<url>` line for the agent
to answer with `capture_secret`. The value goes to the waiting run in the
server's memory only. A shell run has no owner channel and names the HoBo MCP
route instead. Agents never use `request_credential` or another credential
store of their own: the repository's pre-tool hook denies it and
`eval:hand-off-transcript` reports it as `agent-stored-credential`.
Treat a status outside that vocabulary, an error, or a missing tool as a
stop condition. Before opening any owner form for store selection, capture, or
the lifecycle itself, apply the hobo-deploy skill's owner-channel privacy
verification. If that fails, do not open the form; report the missing secure
hand-off. A rendered form alone does not establish privacy.
The relay's existing capture adapter reads a separately configured Infisical
binding; a generic owner-store session is not yet wired to that adapter.
Its `connected` status indicates that the binding was read; it does not verify
owner authentication. `writable` reflects an active writer session. The
adapter accepts a writer identifier in tool arguments, so it is not the
private owner setup described by the setup skill. Capture results carry no
store references.

### headroom — `chopratejas/headroom` (Apache-2.0)
A **token-compression MCP server** (also a CLI/proxy) that shrinks the **context fed to the model** — tool outputs, logs, file dumps — reversibly (`headroom_retrieve` fetches originals). Local-first, **no API keys**. MCP tools surface as `mcp__headroom__headroom_compress`, `mcp__headroom__headroom_retrieve`, and `mcp__headroom__headroom_stats`. It is opt-in for the same reason as Serena; add [`../../scripts/agent/mcp-headroom.sh`](../../scripts/agent/mcp-headroom.sh) to your own MCP config to use it (fails closed with setup remediation when the binary is missing). For automatic compression of *all* traffic you can also run the proxy with `headroom proxy --port 8787`, then launch Claude with:

```sh
ANTHROPIC_BASE_URL=http://127.0.0.1:8787 claude
```

This is optional; see `headroom mcp --help`.

### gbrain — `garrytan/gbrain` (MIT)
A **knowledge-graph memory MCP server** (+ CLI) on the **Bun** runtime: `gbrain capture` ingests notes, `gbrain search`/`query` does hybrid retrieval + synthesis. Repo MCP configs launch via the shared fail-closed wrapper [`../../scripts/agent/mcp-gbrain.sh`](../../scripts/agent/mcp-gbrain.sh) (not bare `gbrain serve`) so a missing binary or initialized provider prints remediation pointing at [`../../AUTH.md`](../../AUTH.md) instead of a host "command not found". The wrapper also reaps PGLite locks whose recorded PID resolves to a non-gbrain process in the current agent PID namespace while preserving real live gbrain holders; the agent-tooling Vitest covers this namespace-crossing case. Run `gbrain init --pglite` once; local Ollama is the zero-key/local-data path.
- ⚠️ **Optional keys + data egress + cost:** remote providers read exactly one of `OPENAI_API_KEY` / `ZEROENTROPY_API_KEY` / `VOYAGE_API_KEY` from gbrain's environment and receive embedding/query text; agents never store such a key (AGENTS.md), so use local Ollama. Don't point them at content you don't want shared. Local Ollama keeps embeddings local. The PGLite store is gitignored. To disable gbrain entirely, decline its MCP server or run setup with `--no-gbrain`.


### SkillOpt — `microsoft/SkillOpt` (MIT)
A **skill optimization research harness**, not a runtime MCP server. SkillOpt treats a markdown skill as trainable external state for a frozen agent: it runs scored rollouts, proposes bounded add/delete/replace edits, accepts only validation-improving candidates, and exports a compact `best_skill.md`. It currently targets direct chat plus Codex CLI and Claude Code CLI harnesses. Use it offline when the repo has scored tasks or benchmark suites worth optimizing against; do not put it in always-on agent instructions. The setup script installs it directly from Git:

```text
git+https://github.com/microsoft/SkillOpt.git
```

It verifies `skillopt-train` and `skillopt-sleep`, and exposes [`../../scripts/agent/skillopt-sleep.sh`](../../scripts/agent/skillopt-sleep.sh) as the repo-local runner. Use the default mock backend for no-spend dry runs, then opt in to `--backend codex` or `--backend claude` when you want real replay on your own budget.

### anti-slop — `dmmulroy/anti-slop` (MIT)
**Opinionated Oxlint rules** that reject low-evidence/low-signal TypeScript patterns (chained type assertions, `unknown` parameters/returns, ad hoc `typeof` narrowing, module mocking, unjustified `as` casts, …). The plugin is **vendored, not an npm dependency**: it lives at [`../../tools/oxlint/anti-slop/`](../../tools/oxlint/anti-slop/) and is wired into [`../../oxlint.config.ts`](../../oxlint.config.ts) with every generic rule at `error` except `require-safety-comment-for-type-assertion`, which stays off; the source policy rejects `SAFETY:` notes on type assertions like any other explanatory comment. The repository adds rules of its own. `no-direct-token-verify` bans `jose` verifiers (`jwtVerify`, `compactVerify`, `flattenedVerify`, `generalVerify`) and `node:crypto` or WebCrypto signature checks on compact JOSE tokens; tokens verify through `verifyJws` or `verifyJwt` from `@hobo/fleet-core/keys`, whose own file is the one exemption, and [`scripts/test/no-direct-token-verify.test.ts`](../../scripts/test/no-direct-token-verify.test.ts) lints reported fixtures beside negative controls (a raw signature, the port). `no-variable-time-secret-comparison`: `===`, `!==`, `==`, `!=`, `Buffer.equals` and `Buffer.compare` on a secret-like operand (a name with a token, secret, signature, mac, hmac, digest, bearer, apiKey, password, nonce or credential word part, or an HMAC digest or signature value) fail lint, and the fix is `constantTimeEqual` from `@hobo/core/constant-time` ([`scripts/test/anti-slop-secret-comparison.test.ts`](../../scripts/test/anti-slop-secret-comparison.test.ts)). It also adds `no-unchecked-archive-join`: it reports `path.join` or `path.resolve` (including `posix`) on a tar, zip or OCI entry name, a link target, a value read from tar header bytes, or request input (`req.url`, `req.params`, `req.query`, `req.body`, a URL `pathname` or `searchParams.get`) unless the value went through `resolveInside` from `@hobo/core/contained-path` or a local function that calls it. Directory listings (`readdir` dirents) are not reported. [`scripts/test/no-unchecked-archive-join.test.ts`](../../scripts/test/no-unchecked-archive-join.test.ts) lints the `scripts/test/fixtures/archive-join` fixtures with that rule alone: every join in `rejected.ts` must be reported and nothing in `accepted.ts`. Another, `no-argv-option-injection`, reads the argument array given to `spawn`, `spawnSync`, `execFile`, `execFileSync`, `execa`, `fork` and `promisify(execFile)` aliases, each branch of a conditional array separately: before the first `--` or `--end-of-options` element, an element taken from data (no literal prefix, not a provably absolute path) fails lint, because a value starting with `-` is read as a flag. It also reports a `"--end-of-options"` after `"rev-parse"` with no `"--verify"` before it, because `git rev-parse` then prints the marker as output. It counts `repoRoot` and `repoPath` imported from `@hobo/repo-root` as absolute paths, like `fileURLToPath`, since both return one. The fix binds an option value as `--flag=value` (`-Xvalue` for a short flag) or moves the operand after `--` (`--end-of-options` for git revisions). A child whose parser has neither form (`gh signoff create --commit <sha>`) takes a value built by `argvOperand` from [`scripts/lib/argv-operand.mts`](../../scripts/lib/argv-operand.mts), which throws on an empty value or one starting with `-`; the rule accepts that constructor only when it is imported from a module named `argv-operand`. The composite actions under `.github/actions` are linted with it too, so their `git config` keys follow `--end-of-options` and `sleep` takes its duration after `--`. It is off in test files ([`scripts/test/no-argv-option-injection-rule.test.ts`](../../scripts/test/no-argv-option-injection-rule.test.ts)). Full-repo `pnpm run lint:slop` stays opt-in because of a large pre-existing backlog. Pre-commit and `agent:check` instead run `pnpm run lint:all -- --staged` (or `--base=<ref>`), both engines over the files a commit or PR actually touches, with warnings denied, so new violations cannot land. `pnpm run lint:slop:changed` (`scripts/checks/lint-slop-changed.mts`) remains for the anti-slop engine alone. Tests and `examples/` apps are linted too: a test reading JSON or HTTP output parses it with a schema instead of an `as` cast. The lane fails closed (exit 2) when git cannot list the changed files (an unfetched or unknown `--base`, no repository), rather than reading that as an empty diff and reporting itself clean ([`scripts/test/lint-slop-changed.test.ts`](../../scripts/test/lint-slop-changed.test.ts)). **Where it actually runs:** hosted Actions are off (see the README's CI section), and the preserved `pr-gate` job only reaches the lane through `agent:check`, so on this repository the pre-commit hook is the one automatic run. The hook is installed by the root `prepare` script; a checkout installed without lifecycle scripts, or a worktree sharing another checkout's `node_modules`, never runs it, and `git commit` is then ungated. Agent sessions close that gap themselves: [`scripts/dev/ensure-hooks-path.sh`](../../scripts/dev/ensure-hooks-path.sh) sets `core.hooksPath` to `.githooks` in the repository's common git config (`git rev-parse --git-common-dir`, so every worktree shares it) when it is unset. It never replaces a value someone chose, acts only on this checkout's own repository (a copy with no `.git` of its own leaves an enclosing repository alone), ignores a `GIT_DIR` or `GIT_COMMON_DIR` it inherits (git exports one to hooks in a linked worktree), prints nothing, always exits 0, and is skipped when `HOBO_SKIP_HOOKS` or `CI` is `1`, `true`, `yes` or `on` (not `0` or `false`), as `scripts/dev/install-hooks.mts` is. It also writes the `hobo-error-catalog` merge driver that `.gitattributes` names (`scripts/ci/merge-driver.mts`), so merging parallel branches regenerates `docs/ci/errors.md` instead of conflicting; `scripts/dev/install-hooks.mts` runs the same script for a human install, and [`scripts/test/merge-driver.test.ts`](../../scripts/test/merge-driver.test.ts) merges two branches that each added an error code. **Branches older than this hook path:** a branch whose `.githooks/pre-commit` predates `6c957806` still runs `pnpm run …` from it, so once any session has set `core.hooksPath`, a commit on such a branch needs a usable pnpm. Merge `main` into the older branch before committing on it. Setting `HOBO_SKIP_HOOKS=1` before a session starts keeps that session from setting the path, but an old hook already in effect does not read it. Every agent this repo configures runs it at session start, each through its own documented event: Claude Code `SessionStart` ([`../../.claude/settings.json`](../../.claude/settings.json)), Codex `SessionStart` with matcher `startup|resume` ([`../../.codex/hooks.json`](../../.codex/hooks.json); project hooks load only once the project `.codex/` layer is trusted and the hook is reviewed with `/hooks`), Cursor `sessionStart` ([`../../.cursor/hooks.json`](../../.cursor/hooks.json)), and Copilot CLI and cloud agent `sessionStart` ([`../../.github/hooks/git-hooks-path.json`](../../.github/hooks/git-hooks-path.json)). [`scripts/test/session-start-hooks-path.test.ts`](../../scripts/test/session-start-hooks-path.test.ts) runs the script and each configured command. Any other tool, or a Codex project that is not trusted, runs `sh scripts/dev/ensure-hooks-path.sh` once per clone. Elsewhere, check with `git config core.hooksPath` (it must print `.githooks`; set it with `pnpm run prepare-hooks`), and run `pnpm run lint:slop:changed -- --base=origin/main` before opening a PR. That gap is how 34 of the 72 TS/JS files changed by the 30 squash-merges after Actions were disabled (#1552–#1581) reached `main` failing this lane; they were cleared afterwards, file by file. The selector in `scripts/dev/relevant-check-policy.ts` chooses that lane for source, automation, `oxlint.config.ts`, `tools/oxlint/`, or `biome.json` changes. The bundled `install-anti-slop` skill (mirrored in `.agents/skills/` and `.claude/skills/` via `npx skills add dmmulroy/anti-slop`, covering Claude Code, Cursor, Codex, and GitHub Copilot) handles reinstall/refresh. Each of the three copies (`tools/oxlint/anti-slop` and both skill assets) carries a `MANIFEST.sha256`, and [`scripts/test/anti-slop-vendor.test.ts`](../../scripts/test/anti-slop-vendor.test.ts) (in `test:scripts`, and selected by pre-commit and `agent:check` when a copy changes) fails when a copy drifts from its manifest or from the others. Local, no keys, no egress.

`oxlint.config.ts` also enables the vendored `anti-slop-codegen/no-unsafe-source-interpolation` rule on every `packages/**/src/**` and `apps/**/src/**` file. It reports a template literal or string concatenation that reaches `writeFile`, `writeFileSync`, `appendFile`, `appendFileSync`, `eval`, `new Function`, `new Script`, `compileFunction` or a `vm` `runIn*` call unless each interpolated value comes from a `@hobo/core/source-literals` quote function, is typed `SafeIdent`, `SafeLiteral` or `SafeFragment`, or is a fixed-format value such as `JSON.stringify` or `Date.now()`. Templates that only add line breaks or indentation around other values are checked through those values. [`scripts/test/anti-slop-codegen.test.ts`](../../scripts/test/anti-slop-codegen.test.ts) runs the rule over a negative-control fixture that must be reported and a safe fixture that must stay clean, and checks the repository config enables it.

**HoBo freshness, cache, correlation, deployment-record, provider-fake and revocation rules.** [`../../tools/oxlint/anti-slop-hobo/`](../../tools/oxlint/anti-slop-hobo/) is HoBo's own Oxlint plugin, kept apart from the vendored copy so its manifest stays upstream's. `oxlint.config.ts` enables it on production sources (`packages/**/src/**`, `apps/*/src/**`, `tools/*/src/**`). `no-unguarded-freshness` rejects a relational comparison on `Date.now() - stamp` anywhere but a function named `isFresh`: call `isFresh(stamp, now, ttl, skew)` from `@hobo/core/freshness`, or compare `Date.now()` with a deadline computed once. `no-unbounded-module-cache` rejects a module-level `Map` or `Set` that a function looks up (`get`/`has`) and grows (`set`/`add`) when nothing ever deletes from it, clears it, reassigns it or reads its `size`; tables filled once at load and registries without a lookup in the growing function pass. [`../../scripts/test/anti-slop-hobo-rules.test.ts`](../../scripts/test/anti-slop-hobo-rules.test.ts) lints a fixture each rule must reject (the negative control) and one it must accept. Both rules come from HOBO-1219; the model behind them is the `verify-derived-lifetimes` skill. `no-recency-correlated-result` (HOBO-1232) rejects a newest-item lookup that follows a dispatch in the same top-level declaration: a run, job, deployment, build or version listing URL with `per_page=1` (or `limit`, `first`, `page_size`), a `{ per_page: 1 }` query object, `[0]` or `.at(0)`/`.at(-1)` on such a listing, or a `latest*`/`newest*` run lookup. A dispatch is a `/dispatches` or `/rerun` path or a `dispatch*`, `trigger*`, `rerun*`, `deploy*`, `launch*`, `submit*` or `enqueue*` call. Look the result up by the id the dispatch returned, or by a correlation id the caller minted; `jobs.length === 1 ? jobs[0] : undefined` passes because it rejects ambiguity, and a lookup before the dispatch, which picks the operation's target rather than its result, passes too. `no-fail-open-decision` (HOBO-1216) applies inside a function that returns `Decision` from `@hobo/core/decision`: it rejects `.some(` and an early `return true`, so every obligation goes through `conjunction`; [`../../scripts/test/anti-slop-fail-open-decision.test.ts`](../../scripts/test/anti-slop-fail-open-decision.test.ts) lints its rejected and accepted fixtures. `no-direct-deployment-record-read` (HOBO-1242), enabled on `apps/cli/src/**` where the deployment views and their port live, rejects reading the local `hobo up` receipt (`readLocalDeployment`, `local-deployment.json`) or folding the Yard deployment log (`deploymentViewProjection`, `topologyViewProjection`) in a view: views take `DeploymentRecords` from `apps/cli/src/deployment-records.ts`, which returns one record per writer (Yard log, local receipt, CD promotion) as a union on `mode`, and switch on it exhaustively. Only `deployment-records-adapter.ts` and the deployment writers (`local-deployment.ts`, `embedded-execution-yard.ts`, `import-command.ts`, `claim-command.ts`, `erase-command.ts`) are exempt in `oxlint.config.ts`, and the rule test pins that list. `no-unstripped-header-forward` (HOBO-1236) rejects passing a caller request's headers (`req.headers`, `new Headers(req.headers)`, `Object.fromEntries(req.headers.entries())`, a spread of them) as the `headers` of `fetch`, `new Request` or a proxy call unless they went through `stripReservedHeaders` or `mintReservedHeaders` from `@hobo/core/reserved-headers`; a hop that forwards headers its own trusted side minted carries an `oxlint-disable-next-line` directive for the rule. `no-not-found-as-revoked` applies inside a function whose name revokes, signs out, expires or deregisters, or that cancels, deletes, stops or terminates a token, session, credential, grant, runner, claim, secret, key, lease, instance, sandbox or login: it rejects a 404, 410 or "not found" branch that does not throw or return `revocationUnknown(...)`, a success status list holding 404 or 410, and a `.catch` or empty `catch` that swallows a revoke call. A revoke ends access only for a documented success on a provider-issued id; use `RevocationOutcome` from `@hobo/core/revocation`. [`../../scripts/test/anti-slop-not-found-as-revoked.test.ts`](../../scripts/test/anti-slop-not-found-as-revoked.test.ts) lints its rejected and accepted fixtures. `no-handle-cleared-before-revoke` rejects clearing a handle (assigning `undefined` or `null`, `delete`, or a `delete`/`clear` call) before an awaited revoke in the same block that uses the handle or a local copied from it; inside a function whose name revokes, any later await counts once the handle was read. A revoke of an unrelated id after the handle moved elsewhere passes. It also rejects clearing a handle in a `finally` block whose `try` awaits a revoke that uses it. If the revoke fails, the handle must still be there to retry it. [`../../scripts/test/anti-slop-handle-cleared-before-revoke.test.ts`](../../scripts/test/anti-slop-handle-cleared-before-revoke.test.ts) lints its rejected and accepted fixtures.

`no-handmade-provider-fake` is at `error` on provider package tests (`packages/internal/providers/*/*/test/**`), and the rules test pins that override: it rejects a function that stands in for `fetch` or a `*Transport` (typed so, stubbed as the global `fetch`, passed as `fetch`/`fetchImpl`/`transport`, or returning a `Response`) when its own body or class names a request path that a pact in the same package records, unless the file serves the suite through `pactBackedTransport`, either itself or through a relative import of a support module that names it. An interaction whose path a matching rule (such as a regex) decides is left out, because `pactBackedTransport` matches exact paths and cannot serve it. Serve such a boundary from the pact and assert `countUnmatched()` is 0 and `fidelityViolations()` is empty; a stub for a hostile answer the pact cannot hold names no recorded path or lives in a pact-backed suite. Because the rule reads the package's pacts, the slop engine's cache fingerprint includes every tracked `*.pact.json`. Its fixtures sit in `scripts/test/fixtures/anti-slop-hobo/provider-fake/`; it comes from HOBO-1227.

`no-interactive-package-manager-spawn` is enabled on every linted file, tests and scripts included: a `spawn`, `spawnSync`, `execFile`, `execFileSync`, `exec` or `execSync` call, a `spawn({ command, args })` descriptor, or any call that passes a `pnpm`, `npm` or `npx` command (also `.cmd`/`.exe` or a path ending in one) next to an argv it can read (a literal, `const`, `Object.freeze` or spreads of them) must carry the flags that keep the child from prompting without a terminal, where it aborts or hangs. A pnpm `install`, `i`, `add`, `remove`, `update` or `rebuild` (and their aliases, `prune`, `dedupe`, `link`, `unlink`, `install-test`) carries `--config.confirmModulesPurge=false`, so a store mismatch cannot abort with `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`; `npx` and `npm exec` carry `--yes` or `--no`, and `npm init` carries `--yes`, before the package name. argv it cannot read, such as one a shared helper returns, is not reported. [`../../scripts/test/anti-slop-hobo-package-manager-spawn.test.ts`](../../scripts/test/anti-slop-hobo-package-manager-spawn.test.ts) lints the `scripts/test/fixtures/interactive-package-manager-spawn` fixtures (left out of the lint scope): every launch in `reject.ts`, the negative control holding the unflagged `SOURCE_WORKSPACE_INSTALL_ARGS` shape, must be reported, and nothing in `accept.ts`.

HoBo-specific rules live in a separate, owned plugin, [`../../tools/oxlint/anti-slop-hobo/`](../../tools/oxlint/anti-slop-hobo/), so the vendored copy stays identical to upstream. `pnpm run typecheck:root` type-checks every plugin in `tools/oxlint`, the lint config, `tools/cue-ts`, the tools' Vitest configs and the TypeScript under `.github`, `.optimizexp` and `deploy` against the installed `@oxlint/plugins` types, and `agent:check` selects it when one of them changes; take node types the plugin API does not name (`Identifier`, `Literal`, `Property`, `FunctionExpression`) and `resolveVariable` from `tools/oxlint/anti-slop-hobo/shared/nodes.ts`. Its `anti-slop-hobo/require-loopback-guard` rule is at `error` for `packages/**`, `apps/**` and `scripts/**` outside tests, contracts, e2e suites and models. It reports a plain-HTTP server that listens on a loopback name (`127.0.0.0/8`, `::1`, `localhost`) unless its handler or `request` listener goes through `guardLoopbackRequests` or `guardLoopbackProxyRequests` from `@hobo/core/loopback`, and a loopback `listen` whose server it cannot trace to its `createServer` call. [`scripts/test/require-loopback-guard.test.ts`](../../scripts/test/require-loopback-guard.test.ts) lints a negative-control fixture that must be rejected and a guarded fixture that must pass. Its `anti-slop-hobo/require-process-group-guard` rule is at `error` for every linted file, tests included. It reports `process.kill(-pid, …)` (or an injected `kill(-pid, …)`) unless `pid` is a spawned child's `.pid`, a variable assigned only from one, a binding typed `GroupLeaderPid` (a brand only a parser refusing pids below 2 produces), alone or as `GroupLeaderPid | undefined` or `| null` (a union with `number` is still reported), or a value the same function compares with 1 or 2 before the kill, and it reports `kill(0)`. kill(2) treats pid 0 as the caller's own process group and -1 as every process it may signal, so an empty or unparsed pid file, `Number("")` or `pid ?? 0` used to kill the test runner itself: the `@hobo/ci-ado` cancellation test sent SIGKILL to its own vitest and `pnpm run test`, which turbo reported as exit 137 with no cause. [`scripts/test/require-process-group-guard.test.ts`](../../scripts/test/require-process-group-guard.test.ts) lints its rejected and accepted fixtures and checks that the rule is enabled everywhere. Its `anti-slop-hobo/no-tagged-digest-image` rule is at `error` for every linted file, tests included. It reports a `name:tag@digest` image reference passed to a class whose exported name ends in `Container` imported from `testcontainers` or `@testcontainers/*` (`new GenericContainer(…)`, `new PostgreSqlContainer(…)`) or to `ImageName.fromString`, whether written as a literal, a `const`, a member of a `const` object literal (also through `Object.freeze`), a template literal or either branch of a conditional. Testcontainers 11 splits the reference at `@`, dockerode then reads the digest as the tag, the pull fails inside a stream nothing checks, and container create reports `No such image`: a merge-queue group failed that way on `postgres:17-alpine@sha256:…`. Pass `name@sha256:…`. It follows import aliases and ignores shadowed names. An imported constant, a parameter or a template substitution that would expand the template beyond 256 combinations is treated as unknown. [`scripts/test/anti-slop-hobo-tagged-digest-image.test.ts`](../../scripts/test/anti-slop-hobo-tagged-digest-image.test.ts) lints the `scripts/test/fixtures/tagged-digest-image` fixtures (left out of the lint scope): every container in `reject.ts`, the negative control, must be reported, and nothing in `accept.ts`.

**HoBo LIFO-restore rule.** `no-lifo-global-restore` rejects writing a saved value back into process-global state: `process.env` (by assignment, by `Object.assign` or by looping over a snapshot), `process.chdir` to a saved `process.cwd()`, and properties of `globalThis`, `global`, `console`, `Date` and `Math`. Save-then-restore is correct only when scopes close in LIFO order; when overlapping scopes close in another order, the first close reverts a value the other still needs. Open an overlay from `@hobo/core/scoped-overlay` (`environmentOverlay()`, `propertyOverlay(owner)`) instead, which keeps one baseline per key, or use `vi.stubEnv`/`vi.stubGlobal` in tests. `oxlint.config.ts` enables it on runtime and test-support code under `packages/`, `apps/`, `tools/`, `scripts/`, `test/` and `examples/`, and turns it off for `*.test.*` and `*.spec.ts` files, whose hooks run in order. The same test lints `lifo-restore-rejected.ts`, the negative control with one case per shape, and `lifo-restore-accepted.ts`. The rule comes from HOBO-1235.

`anti-slop-hobo/require-isolated-git-fixture` is at `error` for test, spec, e2e, feature, acceptance, contract and fixture files. It reports a file that starts git unless its first import is [`test/setup/isolated-git-environment.ts`](../../test/setup/isolated-git-environment.ts) (described below), because under a Git hook the inherited `GIT_DIR` sends the fixture's `git init`, `git config` and `git commit` to the checkout being committed. It follows `node:child_process` imports, aliases and namespaces, a `promisify` of one, a local or relatively imported wrapper called with `"git"`, a `const` command, and git inside a shell string. A type-only import or one placed after another import does not count. A package's `src/testing` code ships, so it clears its environment itself and is outside the rule, as are `.agents` and `.optimizexp`, which lint does not cover. [`scripts/test/require-isolated-git-fixture.test.ts`](../../scripts/test/require-isolated-git-fixture.test.ts) lints ten rejected and three accepted forms in `scripts/test/fixtures/require-isolated-git-fixture` and checks where the rule is enabled.

`anti-slop-hobo/no-environment-credential` is at `error` for the whole tree. It reports a `process.env` or `import.meta.env` read of a credential-shaped name, destructuring such a name from the environment, and any string naming an `env://` locator for one. Credential-shaped names come from `isCredentialName` in `scripts/checks/secret-storage.mts`, the one predicate `secrets:guard` uses too: names ending in `TOKEN`, `PASSWORD`, `SECRET`, `KEY`, `PAT` and the like, the same names with a `_FILE` suffix that point at a credential file (`*_KEY_FILE`, `*_TOKEN_FILE`, `*_PRIVATE_KEY_FILE`, but not `CONFIG_FILE`), and `CREDENTIAL` names. Only the per-job `GITHUB_TOKEN` is allowed. Writes and `delete`s are allowed, and a name the same file plants with `vi.stubEnv` may be read back, so a negative test plants an ambient value with `vi.stubEnv` and restores it with `vi.unstubAllEnvs`. A live lane reads its credential as `owner://<NAME>` through the owner store session and lives in `@hobo/cli` (`apps/cli/test/live-*.test.ts`, run with `pnpm --filter @hobo/cli test:live`), where it skips until that session is established. `oxlint.config.ts` turns the rule off for four exact files and no directory; [the live provider matrix](../reference/live-provider-matrix.md#environment-credential-read-exceptions) lists each with its reason. `secrets:guard` checks the lines a change adds in every language; the rule checks every TypeScript and JavaScript file through `lint:all`, which the PR lint gate runs over the full repository.

`anti-slop-hobo/no-ambient-ai-provider-key` is at `error` for the whole tree. It reports an AI SDK provider factory called with no argument, or with an object literal that has no `apiKey`, `authToken` or other credential option, because the SDK then reads the provider key from the environment. Provider factories are `createGateway` from `ai` and any `create*` export of an `@ai-sdk/*` provider package (`createAnthropic`, `createOpenAI`, `createGoogleGenerativeAI`, `createMistral`, `createXai` and the rest), imported by name or through `await import(...)`. `createOpenAICompatible` is outside it: it reads no key from the environment and sends only a key it is given. An argument whose shape the rule cannot see (a variable, a call, or an object literal with a spread) is accepted, so `createGateway(key)` with `key` built from a resolved `owner://` credential passes, and the caller answers for that value. The SDK helper packages (`@ai-sdk/provider-utils`, the UI and harness packages) are outside it.

`anti-slop-hobo/no-raw-mcp-handshake-name` is at `error` for `packages/**/src`, `apps/*/src` and `tools/*/src`, except `apps/mcp/src/handshake.ts`, which defines the name. It reports `HOBO_MCP_HANDSHAKE` spelled in a string, a template, a member access (`process.env.HOBO_MCP_HANDSHAKE`) or an object key, so the server and its launcher read the one name `@hobo/mcp/handshake` exports. [`scripts/test/no-raw-mcp-handshake-name-rule.test.ts`](../../scripts/test/no-raw-mcp-handshake-name-rule.test.ts) lints a rejected sample (the negative control) and an accepted one.

[`scripts/test/no-environment-credential-rule.test.ts`](../../scripts/test/no-environment-credential-rule.test.ts) and [`scripts/test/no-ambient-ai-provider-key-rule.test.ts`](../../scripts/test/no-ambient-ai-provider-key-rule.test.ts) each lint a rejected sample (the negative control) and an accepted one, and check the repository config enables the rule for the whole tree with only the listed file exceptions.

### hobo Oxlint rules (repository-owned)
[`../../tools/oxlint/hobo/`](../../tools/oxlint/hobo/) holds the project rules, kept apart from the vendored anti-slop copy and wired into [`../../oxlint.config.ts`](../../oxlint.config.ts) at `error` outside tests, contracts and fixtures. The `@hobo/economics-routing` verification model under `model/` is also outside them: its source is pinned by the eligibility proof and refuses repeated ids before it builds a map. `hobo/no-input-default-coercion` reports `|| <literal>` on a raw environment variable or CLI flag, and `?? <literal>` or `|| <literal>` on a value already parsed from one (`Number(...)`, `parseInt`, `parse<Name>(...)`), because an invalid value would then take the default: read the value with `readInput` or `readEnvironment` from `@hobo/core/input` and a CUE check from `@hobo/core/input-schemas`, and default only a missing one with `inputOrDefault`. `hobo/no-unchecked-map-entries` reports `new Map(entries)` built from a function's input list, which keeps the last of two entries with one key without saying so: collect them with `collectUnique` from `@hobo/core/collect-unique`, which tells an identical duplicate from a conflicting one. [`../../scripts/test/oxlint-hobo-rules.test.ts`](../../scripts/test/oxlint-hobo-rules.test.ts) runs both rules over a rejected fixture, asserting every expected finding, and over an accepted negative-control fixture, asserting none.

`anti-slop-hobo/no-compile-into-dist-in-test` is at `error` for test files and helpers. It reports a call that starts `tsrs` with neither `--noEmit` nor `--outDir`: the output then goes wherever the tsconfig points, which in a package is the shared `dist/`, and a test running beside it can import a file the compiler has just emptied. It reads the argument list written in the call, so a list built elsewhere is not checked, nor is a file written into `dist/` by other means. `pnpm run standards:check` refuses the same thing in a package's `test*` scripts. [`scripts/test/anti-slop-hobo-rules.test.ts`](../../scripts/test/anti-slop-hobo-rules.test.ts) holds the negative control.

`anti-slop-hobo/no-real-time-race-in-test` is at `error` for the whole tree and looks only inside `it` and `test` callbacks. It reports two ways a test can lose a race on a busy runner. The first is an awaited real sleep of 1 to 100 ms, followed by an assertion: the sleep does not show that the other step has happened. The second is a real `timeoutMs`, `deadlineMs` or `*TimeoutMs` of at most 100 ms in a test that itself completes a deferred promise late: the deadline can run out before the work has started. Wait for a signal from the step or poll with `vi.waitFor`, and advance a fake clock past a deadline. A test that installs fake timers is accepted, and so are a sleep in a polling loop, a sleep inside a double and a deadline over work that never completes. It cannot see a short budget held in a fixture shared between tests, or one that a successful test has to finish within, so review those by hand. Some sources take `setTimeout` or `performance.now` when they load; a test of those installs the fake clock, calls `vi.resetModules()` and imports the source again. [`scripts/test/anti-slop-hobo-real-time-race-in-test.test.ts`](../../scripts/test/anti-slop-hobo-real-time-race-in-test.test.ts) lints a rejected sample (the negative control) and an accepted one.

**Provider tests replay a pact.** `oxlint.config.ts` also enables `anti-slop-hobo/no-provider-double-without-pact` on every provider test file (`packages/internal/providers/**/test/**/*.test.*`) and test helper (`packages/internal/providers/**/test/**/support/**`). Scripts a test spawns as a separate process, such as the Rivet clients' intrinsic-poisoning fixtures, are not checked: they test the client against a hostile runtime, under which no pact replay can run. It reports a hand-made double that answers provider requests: a function cast to or typed as `typeof fetch` or `HttpTransport`, a function returned from a function whose return type is one of those, a function given as `fetch`, `fetchImpl` or `transport`, `vi.stubGlobal("fetch", …)` and an assignment to `globalThis.fetch`. A file passes when it imports `pactBackedTransport` from `@hobo/testing-core`, `createMockProviderFromPact` from `@hobo/testing-contract-harness` or a relative `pact…` helper module, so it can keep inline doubles for faults a documented API cannot answer (a truncated body, a thrown transport error). A file also passes when one of its doubles returns a call on a value imported from a relative or `@hobo/` module, or a call to a handler that such a value built (`const handle = createAuthorityHandler(…)` and then `handle(request)`), because the test then drives the real HoBo producer rather than a stand-in. The rule skips a function that only throws, such as a guard proving no request is made; the `fetch` handler of an `export default` Worker; `get` and `set` accessors; an object handed over as a Worker service binding (the value of an upper-case key such as `HOBO_RESOURCE_0`); and a double that forwards each request to a real HTTP client (the global `fetch`, or a function imported from `node:http`, `node:https`, `node:http2`, `node:net`, `node:tls` or `undici`), as the opt-in AWS Emulator suite does. It also skips a double that hands its own request arguments to a method of a provider SDK client: a value that a call to a third-party package built, such as `createClient(…)` from `rivetkit/client` or a handle taken from it, because the live Rivet lanes answer from a real engine. A double that only calls the SDK's functions, without forwarding its request through a client, is still reported. A double also passes when it forwards to a function its enclosing function takes as a parameter, such as a recording wrapper around the transport a test hands in, because the caller then chooses what answers. A `fetch` the file declares or imports from anywhere else, or that the double takes as its own parameter, is not a real client. The exemptions are per file: a file that replays one pact passes even if another test in it still uses a hand-made double, so review a partly converted file by hand. A double that forwards to a local HTTP server whose handlers the test writes by hand also passes, so review those by hand too. The fix is a hand-authored pact written from the provider's documented API under the package's `contracts/`, replayed through `pactBackedTransport` with `countUnmatched()` at 0 and no `fidelityViolations()` (see "Chaos lanes" in `AGENTS.md`). `scripts/test/anti-slop-hobo-rules.test.ts` holds the rule's negative controls. The rule comes from HOBO-1228.

HoBo adds one rule of its own to the vendored plugin: `no-partial-order-comparison` ([`../../tools/oxlint/anti-slop/rules/no-partial-order-comparison.ts`](../../tools/oxlint/anti-slop/rules/no-partial-order-comparison.ts), with its same-file type inference in `shared/value-kinds.ts`). It rejects `.sort()` or `.toSorted()` without a comparator on arrays of numbers, dates or records; `<`, `>`, `<=`, `>=` and `localeCompare` on values named as versions, times, sequences, deadlines or due dates (words `at`, `deadline`, `due`, `semver`, `seq`, `sequence`, `time`, `timestamp`, `version`), unless a side is numeric (including `EpochMs` imported from `@hobo/core/measure`) or a `Date` in the same file or carries a unit suffix such as `Ms`; and comparators that return a boolean. The fix is the ordered type's one exported comparator from `@hobo/core/order` (`compareInstants`, `compareSequences`, `compareSemver`, `compareKeyTuples`, `compareCodeUnits`). Every comparator is held to the total-order laws of `@hobo/core/order-laws` (`assertTotalOrder`). [`scripts/test/anti-slop-partial-order.test.ts`](../../scripts/test/anti-slop-partial-order.test.ts) runs the rule over a negative-control fixture it must reject line by line and an accepted fixture it must pass (`scripts/test/fixtures/partial-order`, outside lint scope).

## PR package scope

Follow [One package per PR](../../CONTRIBUTING.md#one-package-per-pr). Name
the package, purpose and immediate base before editing. Check the staged work
with `node scripts/checks/pr-scope.mts --staged --base=origin/main`. For a
stack, substitute the parent branch and set `HOBO_ARCHITECTURE_BASE` to that
branch for the commit hook. Review committed work with
`pnpm agent:check -- --base=<parent>`.

The pre-commit hook runs `lint:pr-scope` through the relevant checks. It checks
the staged changes and the whole proposed PR against the merge base. The PR
gate checks the committed diff. Both count package paths from the workspace
globs and manifests, including deletions and both sides of moves. Changes
outside packages do not add a package. Reviewers still check that shared edits
are necessary and the change is small enough to review and revert on its own.
A push to trunk or a merge group can include multiple reviewed PRs, so CI
applies this limit to individual PRs.

## Repo-local skills

The **repo** skill lives in `.agents/skills/repo`; `.claude/skills/repo` links to it. Use it for setup, cleanup, search, implementation iteration, validation, commits, PRs, deployment, and final handoff. It encodes the repo's performance-first loop: search before validate, validate changed scope before package scope, validate package scope before repo scope, use fast approximate tools first, and leave exact or slow compatibility tools for final proof. Search defaults to local hybrid retrieval: OKF `index.md` files, `tgrep` when available, `rg`, `fd`, `ast-grep`, `git grep`, and memory or semantic tooling only after exact or structural search narrows the target. It does not use Google ingestion or query products by default; LlamaIndex Index v2 is documented as an optional beta/cloud path, not the default.

The **sdlc** skill coordinates implementation, validation, incremental commits, and stacked pull requests. It keeps planning state and design documents outside the repository. Every cross-package feature requires a stack of small PRs. Squash-merge each layer bottom up. Merge the current base into pushed branches. Never rebase or force-push them. Verify the changes on `main` after each squash. The coordinating agent has standing permission to review its own assigned work and squash-merge each layer without asking again. Resolve feedback and wait for all required checks and independent approvals. Respect any request to hold. **`/sdlc --finish`** resumes this process and is optional. Deployment, publication and live trials each require separate authorization. A merge is pushed only when `git merge-tree --write-tree origin/main HEAD` is clean, because GitHub runs no pull request checks on a conflicting head or on one moved by the update-branch API; agents sharing a machine commit with `HOBO_TURBO_CONCURRENCY=1` and `HOBO_RELEVANT_CHECK_CONCURRENCY=1` so the pre-commit checks run serially.

Its landing rules also cover this repository's merge queue: list the session's workstreams first, merge groups test from a detached checkout without `GITHUB_HEAD_REF`, a group past the queue's time limit is re-queued rather than rerun, the supersession workflow reports candidates for review and keeps distinct stack layers open, the merge driver regenerates the error catalog, and merged pull requests are checked against the `PRODUCT.md` delivery goal. The **hobo-setup** skill's "Working with the owner" section shows owner forms through the channel that displays them, verifies results without asking the owner to retest, never stops the process that holds an open form, and checks existing mechanisms and hard constraints before building.

The **gh-stack** skill lives in `.agents/skills/gh-stack`; `.claude/skills/gh-stack` links to it. Non-interactive CLI rules for `github/gh-stack` (`gh stack init|add|submit|sync|merge|view --json`). Install: `gh extension install github/gh-stack` (also `scripts/agent/setup-tools.sh` common layer). Docs: https://gh.io/stacks

The **optimizexp** skill reviews actual UX, DX, and AX behavior, implements improvements, and verifies them with relevant evidence. It uses source code as the visual authority and does not create planning artifacts. Its legacy feature and persona commands retain validation and project inspection, but reject synthetic scaffolds, generated review plans, and backlogs. Doctor repairs do not fabricate persona or experience documents. The design-council classifier requires council review only for visual or interactive surfaces, design-related acceptance tags, explicit requests, or a prior council cycle; other changes record a `no-visual-design-change` exemption. `test/designer-council-sdlc.test.ts` checks both sides: visual paths still require the council, and nonvisual CLI, SDK, docs and example paths are exempt only with a justification.

The **skill-creator-plus** initializer requires a complete description and
instructions. It creates only the requested `SKILL.md`, without placeholder
scripts or unfinished reference files. Its initializer and validator are
TypeScript scripts that Node runs directly (`init-skill.mts`,
`quick-validate.mts`), so creating or checking a skill needs no Python.

Repo-local skills keep Codex-valid `SKILL.md` frontmatter. `pnpm run docs:okf` validates the docs and the `repo` reference bundles.

## Progressive setup

Start with the common layer, then add one supported agent shim only when you need it:

```bash
bash scripts/agent/setup-tools.sh --help                 # flags only (no install)
bash scripts/agent/setup-tools.sh --common-only --no-gbrain
pnpm run doctor                                          # Node/pnpm + agent-tooling (AUTH/MCP/setup/PATH)
pnpm run tools:doctor                                    # pnpm doctor, biome migrate and cue fmt drift (also part of check:all)
# doctor: missing gbrain is a zero-key warn with pasteable --no-gbrain remediation (see AUTH.md)
# later, choose one supported client:
bash scripts/agent/setup-tools.sh --agent claude-code --no-gbrain
bash scripts/agent/setup-tools.sh --agent cursor --no-gbrain
bash scripts/agent/setup-tools.sh --agent codex --no-gbrain
bash scripts/agent/setup-tools.sh --agent copilot --no-gbrain
```

The setup command stops if it cannot enter the checkout before making changes.

The common layer installs agent-agnostic runtimes (`tgrep`, repo-pinned `ast-grep`, `rtk`, `serena`, `headroom`, `skillopt-train`, `skillopt-sleep`, and the **`github/gh-stack`** GitHub CLI extension for stacked PRs) and leaves per-agent plugin/skill registration alone. Agent-specific layers only install shims for the selected supported client. Devcontainers run the common layer by default through [`.devcontainer/post-create.sh`](../../.devcontainer/post-create.sh), avoiding prompts, global CLI mutations, and optional gbrain setup during container creation.

## Per-agent wiring
| | MCP servers (hobo, hobo-relay, gbrain, Higgsfield; Serena and headroom opt-in) | Skills (mattpocock, ponytail, impeccable) | Plugin / optimizer |
|---|---|---|---|
| **Claude Code** | `.mcp.json` (auto-discovered) | `.claude/skills/` (incl. mattpocock) | `.claude/settings.json` for Superpowers; SkillOpt can run offline |
| **Cursor** | `.cursor/mcp.json` | `.agents/skills/` + `.cursor/rules/` | — (no plugin support) |
| **Codex** | trusted-project `.codex/config.toml`; copy to `~/.codex/config.toml` or use `codex mcp add …` for a global fallback | `.agents/skills/` + `AGENTS.md` | `codex plugin marketplace add/install` (per-machine); SkillOpt can run offline |
| **GitHub Copilot CLI** | `.vscode/mcp.json` (`hobo-relay`) | — | `copilot plugin marketplace add/install` (per-machine) |

Committed so a clone is wired up: `.mcp.json`, `.cursor/`, `.vscode/mcp.json`, `.codex/config.toml`, `.claude/skills/`, `.agents/skills/`, shared MCP wrapper scripts, `AGENTS.md`, `CLAUDE.md`, `skills-lock.json`. Opening the repo in Claude Code/Cursor will prompt to start the `hobo` + `serena` + `headroom` + `gbrain` MCP servers — decline if unwanted.

## Install
```bash
bash scripts/agent/setup-tools.sh --help        # flags only (no install)
bash scripts/agent/setup-tools.sh --common-only --no-gbrain # common/devcontainer-safe layer
bash scripts/agent/setup-tools.sh --agent codex --no-gbrain # add one supported agent shim
bash scripts/agent/setup-tools.sh              # common + all supported shims
bash scripts/agent/setup-tools.sh --no-skillopt # skip microsoft/SkillOpt install
```
Requires: Node ≥18 (`npx`/`pnpm`) for ast-grep and skills, Python ≥3.10 (`pip`) for headroom/SkillOpt, `uv` (or Python to install `uv`) for Serena, GitHub CLI or Cargo for tgrep, Homebrew or Cargo for RTK, and Bun for gbrain. Put `$HOME/.local/bin` (RTK, headroom, Serena fallback, SkillOpt CLIs) and `$HOME/.bun/bin` (gbrain) on your `PATH`.

## Trust / provenance
- `mattpocock/skills`, `ponytail`, `superpowers`, `Serena`, `headroom`, `RTK`, and `anti-slop` are local with no egress (superpowers has optional, disable-able telemetry). `gbrain` is the only always-configured MCP tool with third-party data egress + cost; SkillOpt may call whatever model/backend you configure for offline training or sleep runs; its default sleep `mock` backend is no-spend and deterministic.
- `npx skills add … --copy` writes real files (not symlinks) so they're committable and reviewable. `skills-lock.json` pins versions.
- Review skill files before trusting them — they run with full agent permissions.


## Maintenance gates

Agent-tooling changes count as repo behavior changes. Prefer cross-agent config first: shared wrapper scripts under `scripts/`, devcontainer/common-layer setup, shared skills under `.agents/skills/` where supported, then minimal Claude/Cursor/Codex/Copilot shims. When changing one supported agent config (`.mcp.json`, `.cursor/mcp.json`, `.codex/config.toml`, `.claude/settings.json`, or setup scripts), check and update the peer configs in the same PR. Update `AGENTS.md`, this file, or another relevant README in the same change when editing `.agents/`, `.claude/`, `.codex/`, `.cursor/`, `.mcp.json`, or setup scripts. The `architecture:guard`, `docs:freshness`, CI, and `.githooks/pre-commit` gates enforce architecture evidence and documentation freshness before merge. The pre-commit hook auto-installs on `pnpm install` through a `prepare` lifecycle script (`scripts/dev/install-hooks.mts` and `scripts/dev/ensure-ts-autocode-links.mts`, which fail-closed checks that `ts-autocode-grounding` is linked under `packages/internal/runtime/core/node_modules` and the training cone is present — it never runs nested `pnpm install`, so prepare cannot recurse); it is skipped when `CI` or `HOBO_SKIP_HOOKS` is `1`, `true`, `yes` or `on`, and `pnpm run prepare-hooks` still wires `core.hooksPath` manually. After `pnpm run pins:fetch`, run a normal root `pnpm install` if the check fails. The hook itself is skipped under the same `HOBO_SKIP_HOOKS` values. Each agent's session-start hook (Claude Code `.claude/settings.json`, Codex `.codex/hooks.json`, Cursor `.cursor/hooks.json`, Copilot `.github/hooks/git-hooks-path.json`) runs the one shared `scripts/dev/ensure-hooks-path.sh`, so a change to that behaviour is a change to the script, not to four configs; see the anti-slop section below.

The `agent-plugin:check` tests in `scripts/test/check-agent-plugin.test.ts` that stub a CI run unset `HOBO_AGENT_PLUGIN_SKIP_RELEASE_TRAIN`, so a local commit made with that skip still checks the CI path. The build and check scripts load package code through the root `package.json` import map (`#hobo/ci`, `#hobo/core/order`).

## Dependency updates

[`.github/dependabot.yml`](../../.github/dependabot.yml) proposes updates every Monday. It waits seven days
after a release, and pnpm applies the same wait to the other packages it resolves for that update.

- **Ranges.** `increase-if-necessary` leaves a range alone when it already allows the new version, so the pull
  request changes only `pnpm-lock.yaml`.
- **Exact pins used by one package** get their own pull request, which fits
  [one package per PR](../../CONTRIBUTING.md#one-package-per-pr).
- **Exact pins shared by several packages** are collected in the `shared-pins` group. That pull request
  fails `lint:pr-scope` by design: use it as the list of what is due, and make the change as a stack.
- **Majors** are not proposed. Take one deliberately, after reading its changelog.
- **Patched or overridden packages** (`patchedDependencies` and version `overrides` in `pnpm-workspace.yaml`)
  are not proposed, because the manifest is not what decides their version. Update the override or patch by
  hand. Add a package to `ignore` when you patch or override it, and remove it with the patch.

The `vercel>@vercel/cli-support` override drops an optional package that only operating systems without a native
Vercel CLI use. Keep it while those systems are unsupported.

Some `overrides` exist only because a parent package pins a version with a known advisory and no parent release
fixes it. Remove one as soon as its parent allows the fixed version:

| Override | Remove when |
| --- | --- |
| `@ai-sdk/harness-opencode>ws` | the adapter depends on `ws` 8.23.0 or later |
| `@dagger.io/dagger>adm-zip` | the Dagger SDK depends on `adm-zip` 0.6.1 or later |
| `@dagger.io/dagger>tar`, and `patches/@dagger.io__dagger@0.21.12.patch` | the Dagger SDK depends on `tar` 8 and checks its CLI archive before unpacking it |
| `@opentelemetry/otlp-transformer@0.212.0>protobufjs` | `@agentv/core` no longer brings in `otlp-transformer` 0.212 |
| `@opentelemetry/sdk-node@0.218.0>@opentelemetry/propagator-jaeger` | the Dagger SDK uses an `sdk-node` that depends on 2.9.0 or later |
| `@vercel/cli-config>zod` | every `@vercel` package uses a `cli-config` that depends on zod 4.6.6 or later |
| `@bytecodealliance/jco-std>minimatch` | `jco-std` 0.12.3 or later is installed |
| `@earendil-works/pi-coding-agent>minimatch`, `@earendil-works/pi-coding-agent>semver` | the coding agent depends on `minimatch` 11.0.10 and `semver` 7.8.6 or later |
| `@opencode/util>cross-spawn` | `@ai-sdk/harness-opencode` 2.0.11 or later is installed |
| `@opentelemetry/core@2.5.1`, `@opentelemetry/core@2.7.1` | `@agentv/core` and the Dagger SDK use OpenTelemetry 2.8.0 or later |
| `@vercel/queue>minimatch` | `@vercel/queue` depends on `minimatch` 11.0.10 or later |
| `firecrawl>axios` | `firecrawl` 4.61.0 or later is installed |
| `jsdom>parse5` | `jsdom` 31 or later is installed |
| `supports-color@10` | `@poppinss/dumper` depends on `supports-color` 11; until then a second version splits Vitest into two instances and `rejects.toThrow` fails |
| `tuf-js>@tufjs/models` | `tuf-js` 6.0.3 or later is installed |
| `jaeger-client>uuid` | the Dagger SDK no longer brings in `jaeger-client` |
| `svgo>css-select`, `svgo>css-what` | `svgo` depends on `css-select` 7 and `css-what` 8.1.0 or later |

`pnpm-workspace.yaml` applies the seven-day wait to every install, add and update that picks new versions:

| Setting | Why |
| --- | --- |
| `minimumReleaseAge: 10080` | seven days, in minutes; pnpm's own default is one day |
| `minimumReleaseAgeStrict: false` | strict mode refuses `pnpm add` and `--fix-lockfile` while the lockfile pins a version under a week old |
| `trustLockfile: true` | without it, every install, frozen ones included, re-checks versions already pinned and fails on a young one |

With strict mode off, pnpm still takes a young version when you name it exactly or when nothing older fits. The
`release-age` lane below refuses it. `--fix-lockfile` can move a pinned young version back to an older one.

To take the newest version the existing ranges allow, name the packages. This
changes only `pnpm-lock.yaml`; `--no-save` keeps the manifests as they are:

```bash
pnpm update -r --depth Infinity <package...> --lockfile-only --no-save --ignore-scripts
```

pnpm adds every younger version it accepts to `minimumReleaseAgeExclude` in `pnpm-workspace.yaml`. Delete those
entries before committing. `standards:check` refuses them, and any change to the three settings
(`scripts/checks/release-age-settings.mts`), because exceptions belong in `release_age.cue` with a reason. With
`--staged` it reads them from the staged file, not the working copy.

The [`release-age` lane](../ci/lanes.md#seven-day-wait-on-new-versions) checks the wait on every pull request that
changes `pnpm-lock.yaml`, however the versions got there. It fails on an added version that has been on npm for
less than seven days. Run `node scripts/ci/release-age.mts --base=origin/main` before pushing. If it refuses a
version, pick an older one, wait until the date it prints, or, for a security fix that cannot wait, add an
exception to [`release_age.cue`](../../scripts/ci/data-models/release_age.cue). A Dependabot security update can be
younger than a week and then needs that exception too.

`docs:freshness` does not count the generated `pnpm-lock.yaml` as authored code, so a lockfile-only
update (with at most a workspace `package.json` pin, which the gate also does not count) needs no
documentation line. A root `package.json` or `pnpm-workspace.yaml` change still does.

pnpm 10 applied the seven-day wait to versions the lockfile already pinned, so every npm run failed or timed
out from 16 November to 21 December 2026. pnpm 12 with `trustLockfile` applies the wait only
to versions it newly picks.

## PR impact classification (shadow)

`scripts/ci/impact-classifier.mts` classifies changed paths as meaningful or inert (identical bytes, canonical-JSON equality, whitespace-only markdown, or an unchanged TypeScript token stream once trivia is dropped; directive comments, JSDoc, shebangs and ASI-significant newlines stay meaningful). Added or deleted files, unparsable input, a missing base or tokenizer, and a change set of more than 300 paths are always meaningful. The PR impact gate runs it in shadow mode by default (`HOBO_IMPACT_GATE=shadow` repo variable): it only reports the lanes inert paths would drop, and execution is unchanged. `HOBO_IMPACT_GATE=enforce` is currently an alias for shadow — no wiring consumes the classification in any mode. Nothing consumes the meaningful-paths file yet — raw-text-scanning tests (design lint, redaction walks) and known scanner false-inert classes (regex literals, JSX text, newlines inside block comments) make inert enforcement inside `packages/**` unsafe until scan roots are modeled and the tokenizer is parser-driven, so shadow counts are optimistic and are not enforcement evidence; `off` disables classification, and a change to the classifier itself always classifies every path meaningful. The classifier is Node-builtins-only and fail-closed — without a loadable `typescript` package (the pre-install path) code files stay meaningful, and the tokenizer bails to meaningful whenever a scan stops advancing or either side fails to parse (per-extension script kind: TS/TSX/JS/JSX). `scripts/ci/dependent-tests.mts` accepts `--base=` so its root `package.json`/`turbo.json` scoping matches the workflow's `affected-lanes` decision; scripts-only manifest edits no longer widen merge-group workspace tests to the whole workspace. Tests: `scripts/test/impact-classifier.test.ts`, `scripts/test/dependent-tests.test.ts`; the latter lists by name every suite whose vitest config merges the root config, so adding such a package (for example `provider-agent37`) means adding it to that list.

## Upgrading root development tools

A root tool's own check shows whether an upgrade changed its results. Run the matching one before committing:

| Tool | Check |
| --- | --- |
| ESLint and the Babel parser | `pnpm run lint:oracles` |
| PostCSS | `pnpm run design:lint` |
| Vue | `node --test scripts/test/impeccable-framework-capture.test.ts` |

## Code formatting with Biome

`biome.json` drives one repo-wide linter and formatter. What gets linted is defined once, in [`scripts/lib/lint-scope.mts`](../../scripts/lib/lint-scope.mts): everything the repository authors and maintains, wherever it lives (including `.github/actions/`, `deploy/` and root configuration files), and nothing else. It leaves out agent-tool copies of installed skills (`.agents/`, `.claude/`, `.cursor/`, `.github/skills/` and the other agent directories), tool state (`.hobo/`, `.optimizexp/`, `.impeccable/`), vendored code (`external/`, `tools/oxlint/anti-slop/`), third-party data (`apps/ci/src/eff-long-wordlist.ts`, the EFF word list), build output, generated trees (`_generated/`, `generated/`, contract API snapshots, `*.snap`; the relay's `_generated-assets/` stay linted, because their generators format them with Biome and CI rebuilds them to check the tree is clean), the `fleet-vocabulary` checker corpus and the `archive-join` rule fixtures (deliberately rule-breaking input), and every `**/*.json` file. Gitignored files are never linted: `lint:all` lists files through git, and `biome.json` turns on Biome's git integration (`vcs.useIgnoreFile`), so running Biome directly, as `lint:code:fix` and editors do, skips them too; before that, a direct run checked the gitignored `apps/site/public/examples/runtime/station.js` bundle and reported 479 errors in it. JSON is excluded on purpose: the repo pins byte-exact golden manifests, Pact fixtures, and the lockfile, and a formatter pass would break their hashes. `oxlint.config.ts` imports the same list, `lint:all` passes an engine only the files it selects, and [`scripts/test/lint-scope.test.ts`](../../scripts/test/lint-scope.test.ts) fails if `biome.json`, Oxlint or the lane disagree, checked against the files Biome actually processes. Before the audit the lane handed the engines 12,011 and 10,062 candidates, of which Biome ignored 3,926 and Oxlint linted 61 generated WIT bindings Biome skipped; now each engine receives about 7,920 files and processes all of them. The root `vitest.config.ts` keeps its two-space indentation through a formatter override, and `packages/internal/ui/connect/` no longer carries a nested `biome.json`: the root configuration now covers it with the same settings. Linting covers the same files as formatting, HTML-ish files (`.astro`, `.vue`, `.svelte`) included, and Tailwind directives parse in CSS. There is no lint budget or baseline: every finding is fixed, and warnings fail. That includes Biome's `noAdjacentSpacesInRegex`: write a run of literal spaces in a regular expression as a counted quantifier, such as `/^ {2}x/`. A file that reaches `main` with a finding through a pull request that did not run the whole-repo lint, as `scripts/test/release-integration-job.test.ts` did with an unsorted import block, fails the next whole-repo run, and that run's pull request fixes it. Run `pnpm run lint:code` to check and `pnpm run lint:code:fix` to apply safe fixes. In CI, the `pr-gate-validation` lane ([`scripts/ci/lanes/pr-gate-validation.sh`](../../scripts/ci/lanes/pr-gate-validation.sh)) runs `lint:all` (both engines, whole repository), which seeds its cache from `refs/hobo/lint-cache` as described below, so a PR lints only the files whose content no earlier run has seen. A fix to an inline `<script>` in an HTML page also changes that script's `sha256-` source in the page's Content-Security-Policy, as for `apps/site/public/github-app/index.html`; otherwise the browser blocks the script.

## Cached linting

`pnpm run lint:all` runs every code linter through one runner, [`scripts/checks/lint.mts`](../../scripts/checks/lint.mts), with a per-file result cache ([`scripts/lib/lint-cache.mts`](../../scripts/lib/lint-cache.mts)). It has two engines ([`scripts/lib/lint-engines.mts`](../../scripts/lib/lint-engines.mts)): `slop` (Oxlint with the anti-slop JS plugin, warnings denied, over every JS/TS/Astro file Oxlint would walk from the root) and `biome` (`biome check --error-on-warnings`, lint, format and import order, over every file Biome reads: JS/TS, JSON, CSS, GraphQL, HTML, Astro, Vue, Svelte and SVG in `packages/`, `apps/`, `tools/`, `scripts/`, `test/` and `examples/`). `lint:slop` and `lint:code` are those engines alone, and `lint:slop:changed` uses the same cache, running one Oxlint process at a time over batches of at most eight files. Every package's `lint` script is the `biome` engine scoped to that package (`lint.mts --engine=biome --here`), so a package lint reads and fills the same cache, and turbo's `lint` task hashes the root `biome.json` and the runner. Pass `--engine=<name,...>` to pick engines, `--base=<ref>` or `--staged` to lint changed files only, `--here` to lint the current directory only, and `--no-cache` to bypass the cache. A result is keyed on the file's path and git blob id, which is exact for rules that read one file at a time, as every rule now enabled does. An engine whose rules read across files (Biome's project rules such as `noImportCycles`, `noUnresolvedImports` or `noUndeclaredDependencies`; `lint-engines.mts` marks Biome `crossFile` as soon as `biome.json` enables one) is keyed instead on a dependency key from [`scripts/lib/lint-graph.mts`](../../scripts/lib/lint-graph.mts): a hash over the file and everything it reaches through its imports. Each import cycle is hashed as one unit. A file's reach also includes its nearest `package.json` and `tsconfig.json`, `pnpm-lock.yaml` when it imports an installed package, and the text of any import that resolves to nothing, so creating or deleting the target changes the key. Workspace packages resolve through their `exports` map, with `dist/<x>` mapped back to `src/<x>`. A name in the root `package.json` `imports` map resolves to the file it maps to. An import that names neither a workspace package nor an installed one, such as a path alias, depends on every source file of the owning package. Import lists are cached per blob id in `imports.cache`, and the keys in `keys.cache` under a digest of every tracked path and blob id, so a run with nothing changed skips the graph. With `--staged` or `--base`, such an engine lints the changed files plus every file that reaches a changed or deleted one; editing `packages/internal/core/patterns/src/yard-merge.ts` re-lints the 502 files that import it through `@hobo/patterns`, while editing a leaf test re-lints that test alone. `--cross-file` forces this mode on any engine; on this repository a warm full run in it takes about 270 ms, against about 225 ms for blob-only keys.

**Lint efficiency rubric.** `pnpm run lint:bench` ([`scripts/checks/lint-bench.mts`](../../scripts/checks/lint-bench.mts)) prints the metrics lint changes are judged on, each the median of three runs against a scratch cache directory: `cold` (full `lint:all` with an empty cache and no seed), `seededCold` (the same, seeded from `refs/hobo/lint-cache`), `warm` (full `lint:all` with nothing changed), `oneEdit` (full `lint:all` after one file changes), `precommit` (the pre-commit lane, `lint:all --staged`, with one staged file), `packageLint` (one package's `lint` script), `cacheBytes`, and `packageLintScripts`. Two rule metrics sit beside them: rules enforced by more than one engine (target zero) and linter processes per commit (target one). The rules follow from that: a rule the formatter, the import organizer or the compiler already enforces does not also run as a lint rule, so Oxlint's default `correctness` category is off in `oxlint.config.ts` and only the 27 native rules Biome has no equivalent for are enabled beside the anti-slop plugin, while type-aware Oxlint rules stay off because the lane does not run the type checker. Formatting and import order belong to Biome's formatter and its `organizeImports` assist, not to lint rules. That assist sorts relative imports by path, so `../checks/` sorts before `../ci/`; `biome check --write` applies the order. Biome's `useImportType` stays on beside `verbatimModuleSyntax` because not every TypeScript file reaches a type-checked project, and it autofixes. Measured on a 4-core container:

| Metric | Before | After |
|---|---:|---:|
| `cold` wall / CPU | 21,548 ms / 84,415 ms | 20,118 ms / 78,886 ms |
| `warm` | 309 ms | 225 ms |
| `oneEdit` | 476 ms | 367 ms |
| `precommit` | 1,315 ms (two processes) | 375 ms (one process) |
| `packageLint` | 745 ms (through pnpm) | 201 ms |
| Oxlint native rules / duplicated in Biome | 114 / 78 | 27 / 0 |
| CI `pr_affected` package `lint` tasks | uncached | replay the restored lint cache |
| `warm`, verdict replay and leaner change detection | 225 ms | 152 ms |
| First full run in a new worktree of a warm clone | 18.5 s | 0.4 s |
| First full run in a fresh clone (`seededCold`) | 20.1 s | 0.29 s |
| `cold` wall / CPU after Biome 2.5.2 → 2.6.10 | 20,118 ms / 78,886 ms | 14,004 ms / 51,456 ms |
| `cold` wall / CPU after Oxlint 1.79 → 1.96 | 14,004 ms / 51,456 ms | 13,064 ms / 50,914 ms |
| Files handed to Biome / Oxlint (lint scope audit) | 12,011 / 10,062 | 7,925 / 7,913 |
| `cold` wall / CPU after the scope audit | 13,064 ms / 50,914 ms | 11,315 ms / 43,853 ms |
| Anti-slop engine cold on 9,194 files after Oxlint 1.96 → 1.98 (four processes, interleaved runs on one machine) | 8,805 ms | 7,775 ms |
| One-file Biome check through the platform binary instead of the Node launcher (mean of ten runs) | 89 ms | 47 ms |
| `lint:all`, nothing changed, after the lint scope became one compiled pattern (17,093 tracked paths: 23 ms → 2 ms) | 237–242 ms | 199–225 ms |
| One-file Oxlint run started with the running Node binary instead of the `node_modules/.bin` shell launcher (ten runs) / `lint:all` after one edited file (interleaved, median) | 182 ms / 440 ms | 160 ms / 432 ms |
| `lint:test-deps`, nothing changed | 11,645 ms | 287 ms (653 ms through `pnpm run`) |
| `lint:boundaries` (runs in every `build:packages`), nothing changed | 5,010 ms | 257 ms (454 ms through `pnpm run`) |
| `lint:boundaries` on a verdict miss with a warm parse cache, after it gained the relative cross-package import rule (three runs) | 726–739 ms | 987–1,053 ms |
| `lint:oracles` (ESLint), nothing changed | 4,456 ms | 240–305 ms (519–614 ms through `pnpm run`) |
| `lint:domain-boundaries`, nothing changed | 748 ms | 260–300 ms |
| `lint:shell:changed`, nothing changed (Node type stripping instead of `tsx`) | 243 ms | 108–127 ms |
| `pnpm run lint:lanes`: all seven lint lanes, nothing changed | 23 s (seven `pnpm run` calls) | 266–293 ms |
| `lint:all` with the compile cache set before Node starts and passed to Oxlint, nothing changed / one edited file (interleaved runs) | 231 ms / 495 ms | 190 ms / 436 ms |

The other lint lanes replay the same way. `lint:test-deps` and `lint:boundaries` parse every source file with the TypeScript compiler to read its imports; [`scripts/lib/module-facts-cache.mts`](../../scripts/lib/module-facts-cache.mts) keeps each file's parsed imports in `.git/hobo-lint/module-facts.json`, keyed by path and content under a fingerprint of the parser and the TypeScript version, so only new or edited files are parsed again, and `lint:test-deps` finds each file's package by walking up its directories instead of scanning every package, loading TypeScript with `require` so Node does not scan the compiler for ES module exports; `lint:boundaries` and `lint:domain-boundaries` read the same parse cache and load TypeScript only when a file needs parsing. [`scripts/lib/check-verdict.mts`](../../scripts/lib/check-verdict.mts) then keys each lane's whole result by a digest of every tracked and untracked file's blob id, checked-out submodule state, the Node version, the lane's own inputs outside git and its arguments, and replays the last 16 results without loading the checker or TypeScript; a run whose digest matches none of them computes and stores a new one, so reverting an edit replays at once. `lint:boundaries` still prints the current commit as `workspace_rev`, and the PR off-path lane reruns `build:packages` when the package-boundary checker in `scripts/checks/` or `scripts/lib/` changes. `lint:domain-boundaries`, `lint:oracles` and `lint:docs --all` (run from the repository root) replay the same way; on a miss `lint:oracles` runs ESLint with its own content cache under `node_modules/.cache/hobo-lint/`, and stores only a finished verdict, never a crash. [`scripts/checks/lint-lanes.mts`](../../scripts/checks/lint-lanes.mts) (`pnpm run lint:lanes`) digests the tree once and looks up the stored verdicts of `lint:test-deps`, `lint:boundaries`, `lint:oracles`, `lint:domain-boundaries` and `lint:docs` in its own process while the other lanes start, using the lane keys in [`scripts/lib/lane-verdicts.mts`](../../scripts/lib/lane-verdicts.mts) that the lanes themselves use; it starts only the lanes without a passing stored verdict, all at once from their `package.json` commands, without a `pnpm run` per lane, prints each lane's time and shows the output only of lanes that fail. `lint:all`, `lint:code` and `lint:slop` set `NODE_COMPILE_CACHE` (under `node_modules/.cache/`) before Node starts, so a warm run reuses the compiled runner instead of starting the TypeScript stripper, and the runner passes the cache directory on to the Oxlint processes it starts. [`scripts/test/check-verdict.test.ts`](../../scripts/test/check-verdict.test.ts) covers replay, the in-process verdict lookup, edits, new files, inputs outside git, reverts, arguments and the parse cache.

`lint:boundaries` also refuses a relative import that enters another workspace package (`relative-cross-package-import`): every tracked source or test file (`git ls-files`; `node_modules/`, `dist/` and `external/` are skipped) whose `import`, `export`, dynamic `import()`, `import()` type or `require` specifier resolves into a different workspace package's directory. Import the package by its name instead. The root's own `scripts/`, `test/` and `model/` files are held to it too: they name a package, or a `#hobo` entry in the root `package.json`. The root exceptions are the `scripts/ci/*-vitest-shard.config.ts` files, which extend a package's test config, types read from a `data-models/` `.cue` or `.proto` file, and the two files in `ROOT_FILES_ON_PRIVATE_SOURCE`. Other files outside every workspace package (root configs and agent skills) are left out, and so is an import that enters the root: a package's `vitest.config.ts` extending the root config or a model importing `scripts/lib/model-check.mts` is root configuration sharing, and turbo cannot depend on the root package. Each refusal names the importer `file`, the `specifier`, the importer package as `from_path` (`.` for the root) and the target package as `to_path`; packages have no allowlist. The specifier is resolved with [`scripts/lib/relative-imports.mts`](../../scripts/lib/relative-imports.mts), the same resolution and deepest-package owner lookup the dependent-test planner (`scripts/ci/dependent-tests.mts`) uses for these edges. [`scripts/test/check-package-boundaries.test.ts`](../../scripts/test/check-package-boundaries.test.ts) runs the check on a two-package fixture repository, where the imports from another package and from a root test are reported.

The cold run is bounded by the engines themselves (Biome 2.6 parses, formats and lints about 8,000 files, in half the CPU time 2.5 took, and the anti-slop JS plugin costs about 3 s a process to receive each file's AST), and a warm run by process start, TypeScript stripping and `git status`, about 50 ms each. On a GitHub-hosted runner with no restored cache, the first `lint:all` gate took 35 s and still caught an import-order finding that a merge from `main` had brought in. Biome runs with `--error-on-warnings`, so a warning fails the gate and a notice does not. A file whose bytes match `main` is still rewritten when this branch's `biome.json` would reformat it. The cache is what moves the everyday cases: a commit or PR pays only for the files whose content no earlier run has seen.

No machine has to pay the cold run. On every push to `main`, the `Main build cache` job runs `lint:all`, seeded from the previous publication, and publishes each engine's result file as a commit on `refs/hobo/lint-cache` ([`scripts/ci/lint-cache-seed.mts`](../../scripts/ci/lint-cache-seed.mts)). Its relay pins the same `relayrunner/actions` commit as the other Fabric relays (v1.4.0). Only that trusted main-branch job writes the ref; pull requests never do. The lint step is capped at 5 minutes and the publication at 3, and a lint failure there never fails the job. When an engine's local cache is missing or was made under another fingerprint, `lint:all` copies the matching result file from the local `refs/hobo/lint-cache`, and fetches the ref from `origin` once (20 s timeout, no prompt) if the local copy is absent or does not match. Results are keyed by content and fingerprint, so a seed made under different rules, linter versions or config is never used, and a seed entry only answers for a file whose path and blob id are identical. A fresh clone's first full run then lints only the files that differ from `main`: 0.29 s instead of 20 s on the 4-core container. `HOBO_LINT_SEED=0` turns seeding off. [`scripts/test/lint-seed.test.ts`](../../scripts/test/lint-seed.test.ts) covers seeding from the local ref, refusing a seed made under another config, fetching from a remote, and the publication calls.

A file's result is keyed by its path and git blob id (from `git ls-files -s`, and `git hash-object` for edited and untracked files), under a fingerprint of the engine's inputs: the linter's `package.json` version, `oxlint.config.ts`, every tracked file under `tools/oxlint/`, every `biome.json`, `.editorconfig` and `.gitignore`. A changed fingerprint drops the engine's whole cache, and in changed-file mode a changed fingerprint file widens that engine to the whole repository. Clean results and findings are both cached, so an unchanged file never reaches the linter again and its findings are replayed. Nothing from a linter process that did not finish normally is cached: exit 0, or exit 1 with the linter's own summary line, is required. A finding is keyed by the file it names; an absolute path, as newer Biome releases print in their GitHub reporter, is made relative to the repository root first. The provider fake rule reads imported helpers and package contracts, so Oxlint uses dependency keys and includes every tracked `.pact.json` in its fingerprint. Biome's project and type domain rules read other files, so a Biome config that enables `domains` or one of those rules switches Biome to the dependency keys described below. The cache lives in the repository's git common directory, `.git/hobo-lint/` (override with `HOBO_LINT_CACHE_DIR`), so every worktree of a clone shares it; results are content-addressed, so a branch replays any file another worktree already linted, and a new worktree's first full run took 0.4 s instead of 18.5 s. There is one result file per engine. A full run keeps the current tree's entries first and older ones up to three times that count, so switching branches does not throw away the other branch's results. Each engine also records a verdict: a digest of its fingerprint and every selected file's key, with the result. A run whose digest matches replays the verdict without reading the per-file cache. Misses are split across one Oxlint process per CPU, because Oxlint runs JS plugins on a single thread, and each process runs with `--threads=1`: Oxlint reserves a 2 GiB block of address space per thread up front, and a process per CPU each with a thread per CPU panicked in `oxc_allocator` on runners with a few GiB of memory. The runner reads the working tree with two git commands run in parallel (`ls-files -s` and `status --porcelain --untracked-files=normal` with `core.untrackedCache`, expanding any untracked directory with `ls-files -o`), and derives each engine's config file list from that same listing and opens a child's stdin only when it sends input (`hash-object --stdin-paths`). A git command that exits before reading therefore cannot raise `EPIPE`, which on a loaded runner failed every cache test. [`scripts/test/lint-cache.test.ts`](../../scripts/test/lint-cache.test.ts) covers replay, edits, config invalidation, crashed runs and deletions.

Measured on a 4-CPU cloud container over 9,600 files: the commands this replaces take about 39 s (`oxlint .` 9.4 s, `turbo run lint` across 177 packages 28 s, `biome format scripts/ test/` 0.7 s). A cold `lint:all` takes 16 s, a warm one 0.26 s (about 150x), and a warm run after editing one file about 0.5 s. Findings match `oxlint --deny-warnings .` exactly, and injected violations in a package, an app and a script are reported identically to the original commands.

Replacing the engines was measured too, on the same machine. With any anti-slop JS rule enabled, Oxlint costs about 5 s of fixed JS-plugin overhead (native rules alone take 1.2 s). ast-grep with three of the patterns took 2.6 s, `deno lint` 7.3 s and semgrep with one rule 13 s. None of them has the scope analysis that `no-module-mocking` and the `Reflect` rules use, so a port would lose checks. Biome was also weighed against Oxlint's native rules before widening it to the whole repository, over the same 8,030 JS/TS files: Oxlint ran in 3.0 s and Biome lint in 10.6 s cold. Oxlint has an equivalent for 181 of Biome's 228 stable recommended JS, TS and JSX rules, and for none of its CSS, GraphQL or JSON rules; among the missing ones are `noUnusedImports`, `noUnusedFunctionParameters`, `noGlobalIsNan` and `noOctalEscape`, and the mapped rules' defaults differ enough to report 20,367 new findings. Swapping would drop checks, so Biome stays the rule source and the cache removes the cold-run difference (a warm full `lint:all` takes 0.11 s). `oxfmt` formats in 0.8 s against Biome's 5.2 s, but even configured for tabs it would reformat 1,094 files Biome already accepts, so Biome stays the formatter. The cache gets the speed-up without changing a rule.

## Fast local checks with Turborepo

`typecheck` depends on `^build` only. `@hobo/economics-calculator#typecheck` also depends on its own `build`, because its type tests include `model/`, whose verification models import the package's own `dist/`.

The portable MCP bundle targets Node.js. Alchemy's alternate Bun platform modules and Sigil's optional React DevTools remain runtime imports.

Pre-commit checks now route through `check:relevant:staged`, which discovers staged files and runs only the gates tied to those paths. Edits under Alchemy Domain packages (`packages/internal/providers/{iac/alchemy,ci/gh-actions}/src/domain/`, matching `*-domain.test.ts`, `scripts/checks/domain-boundaries.mts`, `scripts/lib/domain-boundaries-scan.mts` or `scripts/test/domain-boundaries.test.ts`) also select `pnpm run lint:domain-boundaries` and that test, which fails when a model it expects is gone; a TypeScript source or `package.json` change under `packages/`, `apps/` or `tools/`, or a change to the package-boundary checker, selects `pnpm run lint:boundaries`, which replays from its stored verdict when the tree is unchanged, so an adapter that gains a dependency beyond the core ports is refused before CI; that gate scans quoted JSON secret-shaped keys (`"token":`, `"api_key":`, …) and `../host` / `../../ci-gh-actions` escapes, not only camelCase schema fields; TypeScript changes in those workspaces select impact-scoped `pnpm run typecheck:effect -- --staged`; and edits under `packages/internal/providers/ci/gh-actions/src/relay-checks/` select the package-local `test/relay-checks.test.ts` vitest lane. Before it, the hook runs its guards on the staged files themselves: `generated:guard`, `plans:guard --staged`, `secrets:staged` (Betterleaks), `secrets:guard --staged` (agents never store secrets: no added Actions secret or variable references beyond the per-job `GITHUB_TOKEN`, secret files, environment credential reads, `env://` locators, secret-storing commands, or committed store coordinates such as real-looking project, identity, team or deploy project ids under binding keys, which live only in the owner's secret store), and `source:guard --staged`, which refuses new explanatory comments and planning or design documents (AGENTS.md, "Plans are not committed"); `scripts/test/pre-commit-hook.test.ts` pins that order. Neither the hook nor that runner needs a package manager for root-script gates. Both start root scripts through [`scripts/dev/run-script.mts`](../../scripts/dev/run-script.mts) (Node 22, which `engines` requires), which runs a package.json script from the repository root with `node_modules/.bin` first on PATH, as pnpm does, and hands it its arguments as positional parameters (`sh -c -- '<script> "$@"'`), never as shell text: `node --run` escapes `'` wrongly, so a base branch whose name held `'` and `;` could corrupt the base or run a command ([`scripts/test/run-script.test.ts`](../../scripts/test/run-script.test.ts), [`scripts/test/pre-commit-hook.test.ts`](../../scripts/test/pre-commit-hook.test.ts)). The runner starts each `pnpm run <script>` gate the policy names that way and each `pnpm exec <bin>` gate from `node_modules/.bin` (`withoutPackageManager` in `scripts/lib/env.ts`, tested in `scripts/test/without-package-manager.test.ts`); an exec of anything but a plain binary name that is installed (an option such as `--filter`, a path, `node`) is refused rather than guessed at, and a gate that cannot start fails with its reason ([`scripts/test/run-relevant-checks-start.test.ts`](../../scripts/test/run-relevant-checks-start.test.ts)). Installs, scripts with `pre`/`post` scripts (which the launcher does not run), root scripts that call pnpm themselves (`install:check`, `test:schema`, `test:property`, `test:contract:*`), Windows, and the `turbo` package-test lanes (turbo runs each package's script through the package manager, so any commit touching a workspace package needs it) still need pnpm; without it those gates fail and the commit is refused. Before any gate, the hook checks that the base is a commit (`git rev-parse --verify`); when `fetch:pr-base` fails it shows the fetch's own error and names `HOBO_ARCHITECTURE_BASE=<ref>`, which skips the fetch; and with no `node_modules` it stops with one line naming the install step and `HOBO_SKIP_HOOKS=1`. No-arg `pnpm agent:check` defaults to `HEAD~1`, so a small committed rebase repair validates that latest change instead of replaying every package touched by the whole PR; pass `--base=origin/main` when intentionally validating the full branch against the PR base. Every gate is chosen from that changed-file list, so when git cannot produce it (an unknown or unfetched `--base`, `HEAD~1` in a depth-1 clone, no repository) `agent:check` exits 2 and names the base, instead of reading the failure as an empty scope and printing `ok` ([`scripts/test/run-relevant-checks-git-failure.test.ts`](../../scripts/test/run-relevant-checks-git-failure.test.ts)); in a shallow clone it names `git fetch --deepen=1` for a `HEAD~n` base, and in staged mode a `--base` it is given must be a commit, since the gates receive it. `lint:docs:changed` and `lint:docs:staged` fail closed the same way ([`scripts/test/run-linters-git-failure.test.ts`](../../scripts/test/run-linters-git-failure.test.ts)). A file list is only as good as the buffer that reads it: Node stops a child whose captured output passes 1 MiB (`ENOBUFS`), and main's `git ls-files` passed that, so `lint:docs` (`--all`) failed with "git could not list the tracked files" while the PR lane (`--base=origin/main`) still passed. The gates that capture a git file list without a bound of their own (`run-linters.ts`, `check-docs-freshness.ts`, `check-technical-standards.ts`) read it with `GIT_OUTPUT_MAX_BUFFER` (64 MiB, `scripts/lib/git-output.ts`), and [`scripts/test/git-output-bound.test.ts`](../../scripts/test/git-output-bound.test.ts) feeds each a repository whose tracked and staged lists exceed the default. Workspace packages under `packages/`, `apps/`, `tools/`, and `examples/` are tested through their own pnpm workspaces when package-test-relevant content changes under `src/`, `test/`, `tests/`, `type-tests/`, `features/`, `contracts/`, `simulation/`, `scripts/`, package metadata, protobuf, CUE, or Pact fixtures. The router batches all touched workspaces into one `pnpm exec turbo run test --filter=./<workspace> …` invocation: `turbo.json` runs with `envMode: "strict"` (so harness-injected `NODE_OPTIONS` never reaches test processes and cannot poison cache keys), task hashes cover only declared inputs (markdown excluded), and unchanged workspaces replay from `.turbo/cache` instead of re-executing. Move-only taxonomy churn and README-only edits still flow through architecture, docs, and standards gates, but they do not schedule every moved package. Protobuf/CUE edits inside a package stay on that isolated workspace path; CUE-backed data-model folders must live inside the owning project/package, and root contract/schema edits outside a package run repository `test:schema` by default. Broad root unit and consumer/provider contract sweeps are final/all-validation lanes only: pass `--final` or `--all` when intentionally paying for that breadth. Root/shared Pact changes mark contract scope, but default relevant checks stay on architecture, docs, root-test, and schema lanes available from the touched paths; broad consumer/provider verification requires explicit final/all validation. Draft-local Pact changes are covered by the owning workspace test instead of escalating to the global `test:contract` sweep. Root scripts and tests are also type-checked: `pnpm exec turbo run typecheck:root` (root `tsc --noEmit` over `scripts/` and `test/`, with `turbo.json` building `@hobo/manifest-bindings`, `@hobo/bindles`, `@hobo/ci-core`, `@hobo/claims`, `@hobo/fleet-connectivity`, `@hobo/core`, `@hobo/economics-dispatcher`, and `@hobo/data-kv` first so imports resolve (the list must cover every workspace package root `scripts/`/`test/` type imports reach — clean ephemeral runners have no leftover `dist/` to mask a missing entry)) runs whenever those paths change. Independent relevant checks run after any package-install guard with bounded concurrency of four by default; set `HOBO_RELEVANT_CHECK_CONCURRENCY` when a CI worker can safely run more or less. Expensive global validators stay impact-scoped: agent evals run only for eval/prompt paths. Root `package.json` changes that only add or update scripts, lockfile importer-only updates, and root task-graph metadata still run install, root-test, standards, docs, architecture guards, and touched workspace tests, but they do not force the all-package `turbo run build typecheck test --filter=[HEAD^...HEAD]` lane (with `lint:all -- --engine=biome --base=HEAD^` in place of the package `lint` tasks; changed `examples/` still run their own `lint` scripts) unless the caller passes `--build` explicitly. A staged test-only change runs the changed test files directly in their package; a file a package's `test/support/release-integration-test-files.ts` lists runs under that package's `vitest.release-integration.config.ts`, because its default config excludes it and would otherwise report no test files ([`scripts/test/script-test-runners.test.ts`](../../scripts/test/script-test-runners.test.ts)). The selector lives in `scripts/dev/relevant-check-policy.ts` so root tests can assert gate choice without executing those gates. The runner has a second guardrail: if selector output includes broad root unit or contract scripts without `--final` or `--all`, it exits before launching them. Every change, the promotion run included, also runs the repository-wide guard tests that scan every tracked file (`REPO_SCAN_VITEST_TESTS` and `REPO_SCAN_NODE_TESTS` in `scripts/lib/repo-scan-tests.ts`, which imports nothing so CI lanes without an install can read it; together under 2 s and no build), because a package-only change can break them: #6264 added a path at the filesystem root under `packages/`, and `test/fixture-paths-at-root.test.ts` failed only on `main`, since `test:root` runs only for root changes. A new test that scans the whole tree goes in one of those lists. The relevant-check path also runs `pnpm run case:check` (Windows case-collision preflight), and one `pnpm run lint:all -- --staged` (Biome and anti-slop Oxlint on the changed files through the lint cache, warnings denied; a changed engine config widens it to the whole repository) for source or automation changes; tracked paths that differ only by case should be handled as separate Windows hygiene work instead of being folded into unrelated cleanup. The architecture guard enforces a single-lockfile rule on every run: it scans all tracked paths (not only the diff) and fails when any nested `package-lock.json`, `yarn.lock`, or `pnpm-lock.yaml` exists — only the root `pnpm-lock.yaml` is allowed (`single-lockfile`), because per-package npm installs drift from the workspace resolution pnpm actually uses. The workspace likewise carries one TypeScript: the root `typescript` devDependency. Package scripts call plain `tsc` (the root `.bin` is on `PATH` under pnpm), and tests that compile TypeScript consumers spawn `node` with the `typescript/bin/tsc` script under the repo's `node_modules` — never `npx`/`npm exec` with a pinned `typescript@x.y.z`, which fetched a second compiler from the network at test time. Turborepo stores cache entries under `.turbo/` and reuses them across Windows, macOS, Linux, and devcontainer runs when inputs are unchanged.

Without `--staged`, `agent:check` also runs every `check:integration` check that reads a changed file, as declared in `scripts/dev/whole-repo-checks.mts`; see [Checks that read the whole repository](../ci/lanes.md#checks-that-read-the-whole-repository).

Without `--staged` or `--promotion`, `agent:check` also runs the formal proofs that read a changed file
(`scripts/checks/changed-proofs.mts`), because no pull request job runs them. The selection is the one the
`state-machine-verification` lane uses. All 94 took 122 s with three at a time on four CPUs. After 180 s it starts no more and
prints `NOT RUN`, the names left and the command that runs them. A change no proof reads runs none.

Checks that can build workspace packages (tests, type checks and Turbo tasks) run one at a time in `agent:check`; the others run beside them. Two builds writing one `dist/` at once can leave an empty file in it, and Turbo then caches that broken build for every later run.

On Windows, `scripts/dev/run-relevant-checks.ts` invokes nested pnpm commands through `cmd.exe /d /c pnpm.cmd`.
This keeps the staged hook path usable in shells where `pnpm` is not directly executable from
`child_process.spawnSync(..., { shell: false })`.

Root scripts that start a child process never let a value from data (a ref, branch, path, remote, setting or command string) reach the child where its option parser would read a leading `-` as a flag. An option value is bound with `=` (`--config=<path>`, `--eval=<code>`), a git revision, ref or remote follows `--end-of-options` (the changed-file reads in `scripts/checks/effect-tsgo.mts` and `scripts/lib/lint-run.mts` included), a path follows `--` or is absolute, `git -C <dir>` is the child's `cwd`, and a `bash -c`/`sh -c` command string follows `--`. `scripts/test/check-fleet-moved-tests.test.ts` and `scripts/test/release-pages-wit.test.ts` drive refs that start with `-` through real git.

Use these commands when working locally or as an agent:

Use `pnpm run check:changed:build -- --base=<ref>` only when you intentionally need the broad package graph build/typecheck/lint/test lane; the default changed-file agent check stays on impact-scoped install, root tests, docs, standards, and architecture gates.

`standards:check` accepts `--base=<ref>` and falls back to `HEAD~1` when that ref is unavailable in a sandbox checkout without remotes; normal clones should still pass `origin/main` or the PR base.

`standards:check` also refuses a tracked file that downloads something with `curl`, `wget` or `fetch` and then executes, extracts or installs it without a pinned digest (`scripts/checks/pinned-downloads.mts`). TypeScript downloads through `fetchPinned(url, sha256)` from `@hobo/core/fetch-pinned`; shell scripts, Dockerfiles and workflows download to a file and check it with `sha256sum -c` against the pinned digest before using it; piping a download into a shell or archive tool is refused even then. `scripts/test/pinned-downloads.test.ts` runs the rule over the refused and accepted fixtures in `scripts/test/fixtures/pinned-downloads/` and over the tracked tree.

`standards:check` also refuses a CLI option that nothing reads (`scripts/checks/unread-cli-options.mts`). It collects the options declared in the CLI shell's tables and in the `parseArgs` tables under `apps/cli/src` and `packages/internal/core/commands/src`, then looks for each name as a property, a quoted name or a destructured field in those sources. A checkout without those sources has nothing to refuse. Remove a refused option with its help and docs, or make its command use it. The rule matches names, so it misses an unread option that shares its name with something else, and an option that is read but cannot change the result. `scripts/test/unread-cli-options.test.ts` plants an unread option in each kind of table.

`standards:check` also refuses a tracked `package.json` that lists one dependency twice in the same `dependencies`, `devDependencies`, `optionalDependencies` or `peerDependencies` section (`scripts/checks/duplicate-manifest-keys.mts`). JSON keeps only the last entry and Biome does not lint JSON, so the duplicate is otherwise silent. `scripts/test/duplicate-manifest-keys.test.ts` covers the rule.

`standards:check` also refuses a root `package.json` command named as a test, check, lint, typecheck, eval, guard, validate or verify command when no workflow, action, mise task or CI lane runs it (`scripts/checks/unreached-commands.mts`). A command that only starts other root commands needs no entry, because each of those is judged itself. Run the command in the lane that owns its files, delete it when another command runs the same files, or give the reason it stays local in `LOCAL_ONLY_COMMANDS`. A reason for a command that CI runs, or that no longer exists, is only reported, so a pull request that adds a lane cannot fail the ones queued behind it. The rule reads command text, so it cannot see a command that a script starts by building its name, and it does not check package-level scripts. It judges nothing when the root manifest has no `scripts`. Two of those reasons rest on measurements: a full `test:coverage` run took 80 minutes on four shared CPUs, and `test:oracles` checks every mutant for hours, so the manual `cd-mutation` lane runs a fixed sample instead.

`standards:check` also refuses a test that runs only when a variable is set, unless one CI command both sets that variable and runs that file (`scripts/checks/gated-tests.mts`). A lane that sets the variable for another file does not count, nor does a workflow or lane that only a person starts: it needs a pull request, a merge group, a push to `main` or a schedule. When CI must not have what the test needs, say so in `GATE_DECLARATIONS`: `needs` names an owner account, a prepared cluster or a tool HoBo does not install; `alternativeTo` names a variable that CI provides for the same file; `providedBy` names the script that provides it, which must mention the file. Each entry carries a reason, and an entry whose tests a lane now covers is reported as a warning, so a pull request that adds a lane cannot fail the ones queued behind it. A name ending in `_*` covers one account's variables. The rule reads `skipIf`, `runIf`, a `skip` option, a choice between a test function and its `.skip`, and an `if` around a `.skip()` call. The same check refuses a test file that its package's `test` script leaves out, by `--exclude` or by naming other paths, unless such a lane runs it or every variable that gates it is declared with `needs`. It does not see a test that returns early without skipping, a file that a Vitest configuration leaves out, or a test skipped because a program is missing from `PATH`.

`standards:check` also refuses a TypeScript file outside `packages/`, `apps/`, `examples/` and `external/` that no type-checked project includes, and a test file there that runs only when a person starts it (`scripts/checks/unchecked-tooling.mts`). The projects are the ones named by the root `typecheck` commands that CI reaches and by each tool's `typecheck` script. A test counts as run when the root tests, its tool's own `test` script, or a lane or suite started by a change or a schedule selects it; a suite that only `workflow_dispatch` starts does not count. Include the file in the root `tsconfig.json` or its tool's project, add its test to a lane, or give the reason in `UNCHECKED_TOOLING`. A reason that no longer covers anything unchecked is reported as a warning. In `packages/`, `apps/` and `examples/` it refuses each added `*.test` or `*.spec` file, and each added TypeScript file under a `model/` directory, that no project named by its package's `typecheck` script includes. It has no exemption list. Files that were already outside when the rule was added are not reported, so a package can include one new file without fixing its older tests. The rule reads command text, so it does not see whether a test skips itself. `scripts/test/unchecked-tooling.test.ts` plants a file that nothing reaches and drops the nightly suite as its negative controls.

`standards:check` also refuses a script that writes files and has a `--check` mode when no change or schedule compares its output (`scripts/checks/uncompared-generators.mts`). A generator counts as compared when a CI lane, a root command that CI reaches or a package's own `test` script starts it with `--check`. Only a command in which `node` runs the script itself, followed by an exact `--check`, counts. Otherwise name the test that compares its output in `COMPARED_GENERATORS`; the rule checks that CI runs that test, but it cannot tell what the test asserts. A script that writes no committed file gives that as its reason. If nothing uses the output, delete it with its generator. The rule cannot see a generator without a `--check` mode, so give a new one that mode. `scripts/test/uncompared-generators.test.ts` plants a generator that nothing compares and one whose test only a person starts.

`standards:check` also refuses a test command, in the root or in any workspace `package.json`, that selects no test, and any script or Vitest config that sets `passWithNoTests` (`scripts/checks/empty-test-commands.mts`). It reads `vitest run` filters, excludes and config includes, `node --test` patterns, Cucumber config paths, `run-tests.ts` categories, and the packages and scripts that `turbo run` and `pnpm --filter` name, and compares them with the tracked files. Point a refused command at the tests it names or remove it. Runs scoped to changed files or to a shard may be empty, so `run-changed-tests.mts` and `dependent-tests.mts` add the option themselves. The rule cannot see a `-t` name or a Cucumber tag that matches nothing, a test that skips itself at run time, or a selection that another program builds. `scripts/test/empty-test-commands.test.ts` refuses one planted command of each form.

`standards:check` also refuses a committed `*.pact.json` that no test replays (`scripts/checks/replayed-pacts.mts`). A replay is a test file that loads the pact, itself or through a module it imports by relative path, and reads its `interactions` (or `messages`, when it records those) or passes it to a replay helper such as `pactBackedTransport` or `createMockProviderFromPact`. A pact loaded by directory counts when the test names its provider or consumer. The pact's name in a comment, a table, an assertion or a test title is not a replay, nor is checking only the participants or `interactions.length`. A pact with no interactions is always refused. `scripts/checks/replayed-pacts.json` holds the only two exceptions: `consumerOnly` gives a reason for each pact that is deliberately not replayed, and `unreplayed` lists the ones still to fix. Both are empty: every committed pact is replayed. An entry whose pact is replayed or gone is reported as a warning and does not fail the check, because a pull request that lands a replay must not fail the ones queued beside it. `unreplayed` takes no pact that was not there at the merge base, so it only shrinks; a pact that moves keeps its entry under the new path. Remove the entry in the pull request that adds the replay. Drop any entry the check warns about when you next change the ledger. The rule reads source, so it cannot tell whether a test compares every recorded field, or which of two pacts loaded by one test it uses. `scripts/test/replayed-pacts.test.ts` plants each refused form. A repository without `scripts/checks/replayed-pacts.json` has no exceptions, so every pact there needs a replay.

- `node --experimental-strip-types scripts/dev/run-script.mts check:relevant:staged` (or `pnpm run check:relevant:staged`) before commit; this is the hook path and should stay fast.
- `pnpm run agent:check` after committing a focused fix; it compares the latest commit with `HEAD~1`. A planned step that cannot start, such as a `pnpm exec turbo` step with turbo not installed, fails with its reason rather than a stack trace.
- `pnpm run check:relevant -- --base=origin/main` when intentionally validating the whole branch against the PR base.
- `pnpm run test:fast` for root test-runner smoke checks; it is root-only, quiet, and writes no runner log artifacts.
- `pnpm run test:unit:quiet` when the full unit lane is needed without heartbeat/pass spam or runner log artifacts.
- `pnpm run test:all` only for full-repo verification or before merging large cross-cutting changes.

The non-staged relevant-check runner forwards its selected `--base` into
`docs:freshness` so PR impact checks evaluate the same merge-base file set even
after install or generated-contract steps touch the local working tree.
It also forwards `--staged` to `standards:check` only for staged validation;
latest-commit and PR-base checks use standards' worktree/base mode.
`docs:freshness` ignores every path under `node_modules`, including the
deps-layer symlinks a CI job links into each workspace package, and does not
count the generated `pnpm-lock.yaml` as authored code
([`scripts/test/check-docs-freshness.test.ts`](../../scripts/test/check-docs-freshness.test.ts)).

When merging `origin/main` into an active branch, recently merged
workspaces may require fresh `pnpm-lock.yaml` importer entries. Keep those
lockfile updates with the merge repair and rerun the normal relevant check path
instead of treating them as unrelated churn.
A text merge can also leave an importer naming a snapshot the other side
removed (for example a `vitest@…(tsx@<old>)` peer string after a tsx bump), and
`pnpm install --lockfile-only` does not notice it; `pnpm install
--frozen-lockfile` reports `ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY`. Point the
importer at the snapshot the workspace resolves, or run
`pnpm install --lockfile-only --fix-lockfile`, and confirm with a frozen install.
A text merge can also leave entries out of pnpm's sorted order. A frozen install accepts that file as it is but writes `node_modules/.pnpm/lock.yaml` sorted, and `hobo-mcp`'s source-workspace check, which compares the two files byte for byte, then reinstalls on every start; in CI that install aborts with `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`. Run `pnpm install --lockfile-only` and check that `cmp pnpm-lock.yaml node_modules/.pnpm/lock.yaml` reports no difference after a frozen install. `scripts/test/pnpm-lock-order.test.ts` names any entry out of that order.
After dependency bumps, run `pnpm dedupe` so transitive packages that several
ranges can share collapse onto one version; a plain install keeps whatever
older versions the lockfile already holds.
Check what a dedupe moves before keeping it: a dependency can change generated
output across minor versions. For example, zod 4.6 emits the provider union under
`$defs.Provider`, while zod 4.4 emitted it at the root. Regenerate and verify
`@hobo/ci-gh-actions`' shipped provider schema when its zod version changes.
A dedupe cannot merge versions a dependent pins exactly. `overrides` entries in
`pnpm-workspace.yaml` such as `vercel>esbuild` move those pins onto a version already in the
tree, reducing the number of native esbuild binaries in an install.
The `workerd` override pins Miniflare, Wrangler and Alchemy to one runtime
build. Update that single pin when upgrading the runtime. Each additional
version adds a binary of over 100 MB to every install.
`@bufbuild/protoplugin>typescript` moves protoplugin's exact TypeScript 5.4.5
pin onto the 5.9.3 already in the tree; the repo generates with `target=ts`,
so protoplugin does not transpile through it.
`miniflare>sharp` moves Wrangler's miniflare 4 from sharp 0.35.2 onto the
0.35.5 that miniflare 5 uses, so one libvips build (about 18 MB per platform)
is installed.
When adding an override re-resolves unrelated peer contexts (for example,
Alchemy's better-auth instances trading `jose` or `drizzle-kit` versions), edit
only the overridden edges in `pnpm-lock.yaml` and confirm with
`pnpm install --frozen-lockfile`, so the change carries no incidental upgrades.
`@bytecodealliance/jco>componentize-qjs` moves jco's QuickJS backend onto the
componentize-qjs 0.6.2 that `@hobo/runtime-wit` uses, so one QuickJS binding
is installed; jco's `componentize` options are unchanged between 0.5 and 0.6.

Agents should prefer the narrowest command that covers the changed files, and should avoid running `pnpm test` or `pnpm run test:all` after edits that touch only one isolated package unless a shared script, root dependency, or contract generator changed. Search first (`pnpm run search <text>`, then ast-grep for code shape), run single-file Bun/Vitest feedback during implementation, and reserve the turbo-backed `pnpm run validate:final` for final validation.

### Tooling choice: pnpm + Turborepo

Research pass, 2026-06-29: Bun has the fastest headline installer and is worth revisiting for Bun-runtime packages, but this repo remains Node-based and needs strict monorepo filtering, workspace linking, lockfile auditability, and CI-compatible security gates. pnpm is the best package-manager fit for HoBo because it combines a content-addressable store, strict dependency graph, strong workspace filtering, and mature Node compatibility. Turborepo remains the task runner because it adds cross-package task caching on top of whichever package manager owns installs, without requiring the repo to adopt Vite or Bun as a runtime.

Chosen stack:

- Package manager: `pnpm@12.30.1` via `packageManager` and `pnpm-lock.yaml`.
- Task runner/cache: `turbo@2.11.16` via `pnpm exec turbo`, pinned in both
  `package.json` and `mise.toml`.
- Runtime for checks: Node >=24, matching `package.json` engines.
- Bundler/dev server: none by default; add Vite only for runnable browser apps, not for docs/proof packages where it would add startup and dependency cost without serving a hot-reload UI.
- Bun: not default. Use only for isolated proof packages that deliberately target Bun APIs or can prove Node-compatibility parity and faster measured gates.

Build-script security is configured through `allowBuilds` in `pnpm-workspace.yaml`: only `@ast-grep/cli`, `@bufbuild/buf`, `esbuild` and `protobufjs` may run install-time build scripts. Workspace packages pin one `esbuild` version (0.28.2) so installs and the bundled CLI image use the same build of esbuild.

### Isolated test temp/log directories

`scripts/dev/run-tests.ts` creates one isolated directory per invocation under the OS temp root, scoped by workspace hash and worker id: `<os-tmp>/hobo-design-tests/<workspace-hash>/<worker-id>/run-*`. Each batch receives its own child temp directory through `TMPDIR`, `TMP`, and `TEMP`, so parallel workers do not share global temp logs or unrelated temp context. Set `HOBO_TEST_TMPDIR` only when a worker needs a different temp base; the runner still creates isolated run and batch children beneath it.

A test, test helper or fixture generator that starts git imports [`test/setup/isolated-git-environment.ts`](../../test/setup/isolated-git-environment.ts) before anything else. Git exports `GIT_DIR`, `GIT_INDEX_FILE` and the like to its hooks, and they beat the working directory: a fixture's `git init`, `git config user.name` and `git commit` then change the checkout being committed. The module deletes those variables from `process.env`, so every process the test starts is clean too, including repository scripts that start git themselves. The names come from `gitEnvironment` in `scripts/lib/pins-git-core.ts`, which `pins-git-env.test.ts` checks against `git rev-parse --local-env-vars`. Do not copy the list into a test, and do not pass `env: gitEnvironment()` to each call instead: one call that forgets it still reaches the outer checkout. A test of a hostile environment sets the variables on the child it starts. [`scripts/test/isolated-git-environment.test.ts`](../../scripts/test/isolated-git-environment.test.ts) runs one fixture under a hostile `GIT_DIR` with the module, which must leave the outer repository's config and refs unchanged, and once without it, which must not.

Root tests import a workspace package by name through its exports, never through `../packages/...`, and the root `package.json` lists each such package in `devDependencies` (for example `@hobo/ci-core`, `@hobo/bindles`, `@hobo/testing-conformance`, or a subpath such as `@hobo/iac-alchemy/bindle`). Exports point at `dist/`, so a script under `scripts/` that runs with plain `node` before a build names the source through the `imports` map in the root `package.json` instead: `#hobo/core/order` is the source of `@hobo/core/order`. A script that runs after a build points its entry at the package's built export instead (`#hobo/cd-release` is `dist/index.js`). A whole package always comes from `dist/`, never from its `src/index.ts`, and `scripts/test/root-imports.test.ts` refuses the latter: a program that also reads the package's `dist/` through another package would hold two copies of its types. With several checkers `tsrs` can miss a clash between two such copies, depending on the machine and on which files are in the program, so `typecheck:root` runs with `--checkers 1` (about 0.8 s slower on four cores). One test keeps a relative source path: `scripts/test/ci-deps-image-mount.test.ts` runs in the image publish job with nothing installed, and `scripts/test/ci-deps-image-contract.test.ts` holds it to that one file. A root test may also name a test world that a private package exports as `./testing/<name>` straight from its `test/` folder, which keeps the test harness out of the package's source and `dist/`. Prefer an entry to a new root dependency: turbo hashes every workspace package the root depends on, directly or not, into every task, so each one added makes more edits miss the whole cache. Declare an entry only for a module the package publishes, either as an exported subpath or re-exported from one; `scripts/test/root-imports.test.ts` fails on any other target. Node reads the map from the root `package.json`, so a sparse checkout or a copied script tree that runs such a script needs that file too. Tools that follow imports resolve these names with `scripts/lib/root-imports.mts`. An entry whose source imports `.js` siblings still needs `--import ./scripts/lib/ts-loader.mts`. The same test compiles a small package both ways to show that one checker reports a type loaded from `src/` and `dist/` together.

The runner does not write batch logs for passing tests. Failed batches keep a bounded output tail in memory; normal runs persist that failure tail to the isolated batch directory, while `--quiet` or `--no-artifacts` keep it off disk and print it only on failure. Use `pnpm run test:fast` for a quiet, no-artifact root smoke lane. Use `pnpm run test:unit:quiet` for the legacy root/draft unit graph with turbo output limited to errors.

`test/fixture-paths-at-root.test.ts` refuses a made-up root path such as `/nonexistent/...` in a test unless its `ALLOWANCES` entry cites the source line that shows the path is never written. The counts are exact both ways: an entry whose literal the test no longer holds fails as stale, so a change that removes such a literal removes its entry in the same pull request.

### Fast docs linting

Docs linting follows the same rule as tests: local hooks lint only changed markdown. `pnpm run lint:docs:staged` reads staged paths, skips immediately when no markdown changed, and passes only relevant files into the CLI/design doc linters. It automatically falls back to a full design-doc scan when a shared catalog changes (`docs/reference/cli-verbs.md`, glossary, ADR index, event-family catalog, or traceability), because those files can invalidate references outside the touched file set. Full lint remains available with `pnpm run lint:docs` for CI or broad documentation refactors.

### EffectTS, Alchemy Domain, and Rivet hosting & testing

The optional `@hobo/iac-alchemy` adapter separates pure `@alchemy.run/domain` models under `src/domain/` from portable runtime hosts under `src/host/` (both covered by `anti-slop-effect/no-service-constructor-imports` in `oxlint.config.ts`). Package `typecheck` scripts run both `tsconfig.json` and `tsconfig.domain-tests.json` so compile-time `@ts-expect-error` negative proofs are checked alongside `@effect/tsgo` (`pnpm run typecheck:effect`). Host packages compose `Domain.InMemory`, `@hobo/iac-alchemy/host/sqlite` (`createSqliteDomainPlatform`), and `@alchemy.run/domain/Rivet` (`DomainRivet.layerDurableObjects`) plus RivetKit SQLite actors (`rivetkit` / `rivetkit/db`), declaring `@alchemy.run/rivet` and `rivetkit` as optional `peerDependencies` and `devDependencies` on publishable packages. Domain and host suites verify `await Effect.runPromise(story())`, `Story.make` BDD specs, shared `ExternalSystem` adapter conformance and `ExternalSystemSchemaError` drift rejection, `Api.clientInProcess` plus real HTTP round-trips (`NodeHttpServer.layerTest` + `Domain.protocolHttp("")`), SQLite restart durability, and live `rivetkit/test` (`setupTest`) actors with `vi.waitFor` broadcasts and bounded `expect.poll` schedule checks. The CI Domain model lives in `@hobo/iac-alchemy/domain/ci`. The station routing Domain model lives in `@hobo/iac-alchemy/domain/stations`. The backend routing and dispatcher Domain models live in the optional `@hobo/iac-alchemy/domain/backend-routing` and `@hobo/iac-alchemy/domain/dispatcher` adapters. See `.agents/skills/alchemy-domain/SKILL.md` for full details.
