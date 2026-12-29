---
type: Guide
title: "mise dev environment (HoBo)"
description: "How HoBo provisions pinned project tools (Node, pnpm, cue, turbo) with mise, and how cloud agents bootstrap them."
tags: [hobo, dev-env, mise]
---

# mise dev environment (HoBo)

HoBo provisions **project** tool versions from the repo-root [`mise.toml`](../../mise.toml) and [`mise.lock`](../../mise.lock). Personal shell, editor, and agent preferences live in the separate **[Hobo-Labs/dotfiles](https://github.com/Hobo-Labs/dotfiles)** repository. Cloud agents and devcontainers call [`scripts/dev/bootstrap.sh`](../../scripts/dev/bootstrap.sh), which installs mise, applies dotfiles, and runs `mise install --locked` with the user's global mise config set aside (`MISE_GLOBAL_CONFIG_FILE=/dev/null/mise.toml`). `--locked` keeps `mise.lock` as committed: without it, a local mise older or newer than the pinned one rewrites the lockfile on every setup. Setting the global config aside keeps personal tools from the dotfiles, which are not in `mise.lock`, out of the locked install. `scripts/test/dev-env-bootstrap.test.ts` runs the bootstrap against a fake mise and checks that it trusts the checkout and installs with `--locked`.

`sjq` is not a mise tool. Its version and the SHA-256 of each Linux release archive (x86_64 and aarch64) are pinned once in [`.github/action-pins.env`](../../.github/action-pins.env), which CI jobs read before mise runs; `scripts/test/sjq-pins.test.ts` keeps the composite action's copy aligned. After the mise tools, `scripts/dev/bootstrap.sh` runs the same installer as CI ([`install-pinned-sjq.sh`](../../.github/actions/install-sjq/install-pinned-sjq.sh)) into `~/.local/bin` and puts that directory on `PATH`. The installer exits without downloading when `sjq --version` already matches the pin and refuses an archive whose digest does not. Tests that drive CI shell steps through sjq, such as the required-check reporter in `scripts/test/pr-batch-route.test.ts`, fail with a message naming sjq when it is missing.

The tool doctor checks all tracked CUE files with the pinned formatter. After a
CUE upgrade, run `git ls-files -z '*.cue' | xargs -0 cue fmt` using the pinned
version before running `pnpm run tools:doctor`.

A commit that changes a `.cue` file runs the tool doctor in the pre-commit hook, so a
file `cue fmt` would change is refused before CI sees it.

## Why mise

mise replaces ad hoc **Corepack-only** Node/pnpm setup, **cue-lang/setup-cue**, curl/brew/cargo installers in [`scripts/agent/setup-tools.sh`](../../scripts/agent/setup-tools.sh), and any parallel version managers (asdf, nvm, volta). One manifest drives local shells, editors, CI (via [jdx/mise-action](https://github.com/jdx/mise-action)), devcontainers, and Cursor Cloud images. **pnpm** remains the JavaScript dependency manager; mise only installs the `pnpm` CLI version pinned in `packageManager`.

## `mise.toml` in this repo

| Section | HoBo usage |
| --- | --- |
| `[tools]` | `node@24`, `pnpm@12.30.1` (matches `package.json#packageManager`), `cue@0.18.1` (schema lane), `go@1.26.12` (CUE validator generation), `shellcheck@0.12.0` (shell lint via `mise exec`), `turbo@2.11.16` (matches root devDependency), `betterleaks@1.10.1` (secret scan: pre-commit staged changes and the CI history scan; the gitleaks successor, same flags and config format), `syft@1.57.2` (release OCI CycloneDX SBOM generation for artifact attestations), `z3@4.15.4` (state-machine proofs; the `github:Z3Prover/z3` backend unpacks the `z3_solver` wheel with `format = "zip"` because the release zip needs glibc 2.38; `mise.lock` keeps its per-platform `[[tools.z3]]` entries in the order `mise install` writes them, sorted by `asset_pattern`, so an install leaves the tree clean for `agent-plugin:build`), `nats-server@2.15.4` (the fleet NATS integration tests' JetStream server; the runner image probes it in both build paths). **`dotnet@10.0.100`** for Nerdbank.GitVersioning lives in `scripts/release/mise.toml` only (not the CI runner image). Python is not pinned: no test, proof or mutation runner needs it, so the runner image skips its 34.7 MB download and 107.6 MB install. |
| `[env]` | Optional project env vars (keep secrets out; use `mise env` + `.env` locally). |
| `[tasks]` | Thin wrappers around existing `pnpm` / Turbo scripts so `mise run build` matches `pnpm run build`. |
| `[settings]` | `experimental = true` only when needed; prefer stable flags. |

Commit **both** `mise.toml` and `mise.lock`. CI, agent setup and the pre-commit `lint:shell:changed` check run `mise install --locked`, which never rewrites `mise.lock`; only `mise lock` regenerates it.

## Lockfile (`mise.lock`)

`mise lock` records per-platform checksums and download URLs for each pinned tool (lockfile version 3 in current mise). Properties:

- **Reproducibility** — same bytes on Linux/macOS/Windows CI and devcontainers.
- **Reviewability** — version bumps show up as lockfile diffs alongside `mise.toml`.
- **Flaky networks** — installing mise itself (`scripts/lib/mise-path.sh`, used by `scripts/dev/bootstrap.sh` and the hosted-runner preflight) retries the whole install up to `MISE_INSTALL_ATTEMPTS` times (default 4) with doubling back-off from `MISE_INSTALL_RETRY_DELAY` seconds (default 2). The mise installer downloads the release and its checksum without retries of its own, so one reset connection used to fail a CI job.
- **Flaky lockfile probes** — `mise install` sends a HEAD request to each lockfile URL before downloading, and GitHub release hosts sometimes answer it with a non-2xx status while the download itself succeeds (failing `cue` or `nats-server`). `mise_install_tools_with_retry` in `scripts/lib/mise-path.sh`, used by `scripts/dev/bootstrap.sh` and the hosted-runner preflight, retries the tool install up to `MISE_TOOLS_INSTALL_ATTEMPTS` times (default 3) with doubling back-off from `MISE_TOOLS_INSTALL_RETRY_DELAY` seconds (default 5); tools that already installed are kept. Fleet and Agent37 runners install missing tools through `syncMissingMiseTools` in `scripts/lib/ci-runner-contract.mts`, which retries `mise install --locked` up to `MISE_TOOL_INSTALL_ATTEMPTS` (3) times.
- **Offline / airgap** — after one online `mise install`, tools live under `~/.local/share/mise` (or `MISE_DATA_DIR`). With no network, mise uses the cache; pre-seed the cache or vendor tarballs for fully offline lanes. Lockfile URLs are still required for cold installs.
- **Regenerate** — after editing `[tools]`, run `mise lock` and commit.
- **Self-hosted job tools** — the self-hosted job-tool step in `.github/actions/ci-runner-preflight/action.yml` also retries `mise install --locked` three times and authenticates release downloads with the job's own token, because an unauthenticated release download can return a body whose checksum does not match the lockfile.

## Backends (how tools resolve)

mise picks a backend per tool name:

| Backend | Examples in HoBo |
| --- | --- |
| **aqua** | `cue` → `cue-lang/cue` releases |
| **node** (core) | `node`, `pnpm` |
| **github** | CLIs distributed as single binaries (dotfiles repo pins `tgrep`, `rtk`, etc.) |
| **npm** / **cargo** / **go** | Available for agent tools; prefer aqua/github when a release asset exists |

HoBo root keeps the **minimal** set required to build and run gates. Optional agent binaries move to dotfiles’ `mise.toml`.

## Trust model

mise refuses to run untrusted config:

- **`mise trust`** — marks a `mise.toml` path as trusted (per user).
- **`MISE_TRUSTED_CONFIG_PATHS`** — colon-separated allowlist (CI/devcontainer).
- **`mise settings set trusted_config_paths`** — persistent trust.

HoBo CI sets trust via mise-action (`install: true` trusts the checkout). The fleet image bakes `/etc/mise/config.toml` from whichever commit last built it, so `build.sh`, the `dev-env-smoke` mise job and every job that runs `ci-runner-preflight` (which exports it to the rest of the job) set `MISE_IGNORED_CONFIG_PATHS=/etc/mise/config.toml`, so the checkout's pins rule; otherwise a PR that swaps a tool fails `mise install --locked` with `<tool> is not in the lockfile`. Devcontainers run `mise trust -a` or trust the workspace file in `scripts/dev/bootstrap.sh`.

The runner checks the first line of `mise exec -- cue version` against the CUE version in `mise.lock`. The command must succeed and report the exact version, with or without a leading `v`. A failed probe, a longer version or a prerelease suffix fails the check.

The scheduled release job skips workspace setup on tag pushes, manual runs and schedules without release changes. For a scheduled release it prepares versioning by fetching the ts-autocode pin and loading the release dependency layer. The version script imports Zod and runs the root workspace’s Nerdbank.GitVersioning CLI. Both must be available in the version job itself because qualification runs on a separate runner. The OCI tag and CLI builds use GitHub-hosted Ubuntu runners with Docker. Their tools are also isolated from the version job.

Nerdbank.GitVersioning's `dotnet` pin stays in [`scripts/release/mise.toml`](../../scripts/release/mise.toml). [`scripts/lib/nbgv-toolchain.mts`](../../scripts/lib/nbgv-toolchain.mts) installs that tool with `mise -C scripts/release install --locked dotnet` and sets `MISE_IGNORED_CONFIG_PATHS` to the absolute path of the repo-root `mise.toml`, appending any value already set (including preflight's `/etc/mise/config.toml`). `mise -C scripts/release` otherwise walks up to the root config, and `mise install` then pulls `betterleaks`, `syft`, and `z3`. A stalled or failed install is retried twice: the first two attempts each get a third of the timeout (60 seconds by default), and the last gets all of it. A timeout stops mise and the installer it started, and `MISE_DOTNET_ISOLATED=true` keeps the SDK in its own directory, so a retry never finds a half-copied SDK. The versioning helper runs the installed `nerdbank-gitversioning` CLI with the parent job's Node executable by absolute path inside `mise exec`, so it continues to work when mise removes its Node directory from `PATH`.

## `mise activate` vs shims

| Mode | When |
| --- | --- |
| **`eval "$(mise activate bash\|zsh\|fish)"`** | Interactive shells and devcontainer `postCreateCommand`; PATH and env update when `cd` changes. |
| **Shims** (`~/.local/share/mise/shims`) | Editors, hooks, and scripts that do not load shell rc files. |
| **`mise exec -- …`** | One-shot commands (CI steps, `mise run` tasks). |

A shim called outside a directory with a mise config looks for the tool further along `PATH`. A test that
puts its own `pnpm` wrapper on `PATH` forwards to the path `pnpm exec which pnpm` prints, not to the shim,
which would find the wrapper again.

HoBo uses **activate** in bootstrap scripts and **mise exec** in CI workflows for explicit, log-friendly steps.

## Entrypoints that start lanes

The pre-commit hook, the agent post-tool source guard and
`scripts/checks/state-machine.sh` run their lanes under the Node that
`mise.toml` pins, whichever Node is first on `PATH`.
[`scripts/lib/pinned-node.sh`](../../scripts/lib/pinned-node.sh) reads the pin
from `[tools]`, keeps the `PATH` Node when it matches, and otherwise puts the
Node from `mise which node` first on `PATH`, so child processes use it too.
When neither matches, the entrypoint stops before any lane and names the
version it found, the pinned version and the fix,
`bash scripts/dev/bootstrap.sh --project-only`.

To start a lane from a shell script, source that file and call
`use_pinned_node <root> <name>` before `node`. In a hook configuration, prefix
the command with `sh <root>/scripts/dev/with-pinned-node.sh`.
The root `package.json` scripts that start checks or tests, such as
`agent:check`, `test:changed` and `test:file`, use the same prefix, so they need
`sh` on `PATH`. The `test:unit:root:<n>` shards inherit the Node of `test:unit`.
`pnpm run standards:check` rejects a git hook, agent hook or root lane script
that does neither. It checks only files Git tracks, so a new hook counts once it
is staged.
Agent hooks that evaluate one policy in process, such as
`scripts/agent/secret-policy.mts`, start no lanes and accept any supported
Node, so they keep guarding a session that has not run the bootstrap yet. The
PowerShell variants in `.github/hooks` also use the `PATH` Node.
`pnpm run doctor` fails when its own Node does not match the pin.

## Caching

- **Tool cache** — `MISE_DATA_DIR` / `~/.local/share/mise` stores extracted installs; safe to mount in devcontainer features.
- **mise-action `cache: true`** — restores GitHub Actions cache for mise data keyed by lockfile hash.
- **Turbo / pnpm** — unchanged; still use Turbo remote cache and `actions/cache` or [`.github/actions/turbo-cache`](../../.github/actions/turbo-cache) where enabled.

## CI (GitHub Actions)

Use the SHA-pinned action (update the pin when bumping):

```yaml
- uses: jdx/mise-action@409a78585f16b1cb5a75497118d8054c35839b01
  with:
    version: "2026.12.15"
    install: true
    cache: true
```

Keep `version` equal to [`mise-version.txt`](../../packages/internal/providers/ci/gh-actions/deploy/ci-runner/mise-version.txt); without it the action installs the newest release at run time. `scripts/test/hosted-mise-installer.test.ts` checks every workflow and Dockerfile against that file.

To move to a new mise, change `mise-version.txt`, the installer digest in [`mise-installer.sha256`](../../.github/actions/ci-runner-preflight/mise-installer.sha256), the three Dockerfiles that repeat both, and the workflow `version` inputs. The version is part of the runner image tag, so the next image build ships the new binary. A self-hosted runner that still has the previous mise can build it: `build.sh` installs the pinned version for that build only, except on a release path.

Then run `pnpm run install:check` and Turbo tasks. **Remove** redundant `actions/setup-node`, `actions/setup-python`, `corepack enable`, and `cue-lang/setup-cue` when those tools are in `mise.toml`. State-machine verification names `z3` in its lane `tools`, so preflight installs it with `mise install --locked` (cached in the runner image and mise installs) and the lane resolves it with `mise which z3`; `ci-runner-preflight` installs no Python.

## Devcontainer

The [Dockerfile](../../.devcontainer/Dockerfile) starts with digest-pinned Python 3.12 slim. The base includes checksum-verified mise. The [local workstation feature](../../.devcontainer/features/workstation/install.sh) installs the compiler, Actions runner libraries and isolated pipx tools with uv after GitHub CLI and Docker. This order keeps large packages out of the intermediate filesystem copies on VFS. Keep the [feature lockfile](../../.devcontainer/devcontainer-lock.json) in sync with the registry features.

Node 24 and npm come from the project mise install during creation. Allow the lifecycle hooks to finish before using Node or running the smoke test. A Docker volume scoped to the devcontainer ID retains `/home/node/.local`, including mise installs, Python user packages, the uv cache and agent tools. Change the volume's platform suffix when changing the distribution or Python ABI. Delete only this container's tools volume when you want to discard these installs and any other user data stored there.

The devcontainer and Cursor images accept an optional `proxy_ca` build secret for installer downloads. When the host sets `CODEX_PROXY_CERT`, the devcontainer also trusts that public certificate during feature installation and at runtime. Keep that image local and rebuild without cache when the certificate changes.

- **postCreate** runs [bootstrap](../../scripts/dev/bootstrap.sh) and a frozen, prefer-offline install alongside Headroom setup. It then builds the CI tools in parallel with agent setup and waits for both. Working SkillOpt commands are reused unless you set `SKILLOPT_SPEC`.
- The act download honors the Node environment proxy settings. Set `NODE_USE_ENV_PROXY=0` to connect directly.
- **postStart** runs [Git setup](#git-performance) on each restart, including existing workspaces.
- pnpm stores packages in `.tools/pnpm-store` so the store and workspace can share files through hard links.
- **Dotfiles** — point `dotfiles.repository` at `Hobo-Labs/dotfiles`, or rely on `scripts/dev/bootstrap.sh` cloning the seed URL.

### Build and verify

Run from the repository root with Docker and the Dev Container CLI installed.

```bash
time devcontainer build --workspace-folder .
devcontainer up --workspace-folder .
devcontainer exec --workspace-folder . bash .devcontainer/verify.sh
```

For a cold benchmark use a clean builder, then repeat the build to measure cache reuse. Sample `df -B1` on the Docker data filesystem once a second and subtract the initial used space from the peak. The final image size alone excludes temporary layers and build cache.

The privileged Docker-in-Docker feature starts its own daemon. Docker uses classic storage driver selection so it can fall back to VFS on hosts that reject nested overlay mounts. The smoke test runs as `node`, checks the toolchain, then builds and runs a child image from scratch without pulling a test image.

### Reusing workstation caches

- Prefer a linked Git worktree for another branch in the same trusted repository. Turbo shares the existing local cache between worktrees by default. Run `pnpm install --frozen-lockfile --prefer-offline` in the new worktree and keep the default Turbo cache directory. Verify reuse with the `Cached` count from `pnpm exec turbo run build --filter=@hobo/ci-gh-actions`.
- After switching to a revision with changed workspace dependencies, run `pnpm install --frozen-lockfile --prefer-offline` at the root without a filter. This refreshes links for consumers too and lets pnpm skip work when the install is current.
- pnpm needs a compatible filesystem and file permissions to hard-link packages. Check the install output for hard links versus copies, especially when seeding from a host with a different umask. Use one `du` invocation for the store and `node_modules` to avoid counting linked files twice.
- Local commands using the pinned Node wrapper, including the pre-commit hook, reuse bytecode under `node_modules/.cache/node-compile-cache`. Existing `NODE_COMPILE_CACHE` paths take precedence. Set `NODE_DISABLE_COMPILE_CACHE=1` when profiling without bytecode reuse.
- To benchmark a rebuild, time `devcontainer up --workspace-folder . --remove-existing-container` in a disposable checkout. This replaces the running container. Compare with starting the same stopped container and with an empty builder, empty tools volume and fresh checkout. Keep the checkout, pnpm store and Docker data on the measured filesystem.

## Cursor Cloud / Codex / Claude remote

Agents without a custom Dockerfile run:

```bash
bash scripts/dev/bootstrap.sh
pnpm run install:check
```

Documented in [AGENTS.md](../../AGENTS.md) and [CLAUDE.md](../../CLAUDE.md). No sudo required; mise installs to `~/.local/bin` by default. Set `MISE_INSTALL_PATH` to an absolute executable path to install or find mise elsewhere. Bootstrap prefers that exact executable, even if its filename differs from `mise`, and adds its parent directory to `PATH`.

The bootstrap and retry tests use local installer fixtures and a temporary home.
They start each `bash` with `--noprofile --norc` and an explicit environment.
Node gives a child a socket for standard input, so bash otherwise reads the
system `bash.bashrc` and adds the host's `PATH` entries.
The [development bootstrap verification skill](../../.agents/skills/verify-dev-bootstrap/VERIFY.md)
models executable selection and bounded installer retries. A failed installer
can leave a file at its destination; inspect or remove it before retrying.

The SDK packaging integration test uses a temporary npm cache, so it does not
need write access to the invoking user's npm cache.

## Hermetic CI runner (`mise oci`)

Self-hosted **`runs-on: hobo`** jobs use a container built from this repo’s **`mise.toml` / `mise.lock`**, not workflow tool installers:

- **Base image only in Docker** — [`packages/internal/providers/ci/gh-actions/deploy/ci-runner/base/Dockerfile`](../../packages/internal/providers/ci/gh-actions/deploy/ci-runner/base/Dockerfile): digest-pinned Debian, [`system-packages.txt`](../../packages/internal/providers/ci/gh-actions/deploy/ci-runner/system-packages.txt), Docker CLI, UID **1000**, pinned GitHub Actions runner bundle.
- **Tool layers** — `[oci]` in [`mise.toml`](../../mise.toml); build with **`MISE_EXPERIMENTAL=1`** and pinned mise ([`mise-version.txt`](../../packages/internal/providers/ci/gh-actions/deploy/ci-runner/mise-version.txt)) on **native Linux** (arm64 or x64, no cross-build).
- **Operator command** — `bash packages/internal/providers/ci/gh-actions/deploy/ci-runner/build.sh` (see [`packages/internal/ci/core/RUNNER-QUEUE.md`](../../packages/internal/ci/core/RUNNER-QUEUE.md)).

Preflight: `node --no-warnings scripts/ci/runner-preflight.mts` (Node 24 native TS; no `pnpm install` / tsx required before CI steps). Runner contract probes invoke every tool with `mise exec -- <tool> …` from the repo root rather than executing mise shims directly; `cue`, `go`, `betterleaks` and `syft` answer `version` instead of `--version`. `build.sh` also verifies `mise exec -- shellcheck --version` before the OCI build. Release sparse checkouts include `.mise/locks` so backend sidecars such as turbo's aube lock remain available. After `mise.lock` changes, rebuild `hobo-ci-worker:local` on the box so the OCI layer ships new tools. Fallback monolithic Dockerfile: [`packages/internal/providers/ci/gh-actions/deploy/ci-runner/README.md`](../../packages/internal/providers/ci/gh-actions/deploy/ci-runner/README.md).

## Cursor Cloud bot babysit bootstrap

When `/cursor/stores/bot/t3-babysit` is a directory, [`.cursor/install.sh`](../../.cursor/install.sh) requires `bootstrap.sh` to be executable and runs it with `--install-only` after `pnpm run install:check`. That restores Grok/Muse/OpenCode auth, T3 babysit scripts, and (when present) `~/.cursor/sdk/auth.json` for the **grok-build** provider without starting the babysit daemon. During image install, when that directory is not mounted, the script skips babysit bootstrap and seeds the T3 0.1.15 runtime from the prefetched `~/vendor-cache` tarball. See [agent tooling](agent-tooling.md#cursor-cloud-t3-code-bootstrap).

## Tasks vs package.json scripts

`[tasks]` in `mise.toml` delegate to existing npm scripts so muscle memory stays (`pnpm run test:unit`). Prefer adding behavior once in `package.json` and wrapping with `mise run` for discoverability (`mise tasks`).

## Related commands

```bash
mise install          # install tools from mise.toml + lockfile
mise doctor           # verify activate + data dir
mise run build        # run a defined task
mise exec node@24 -- node -v
bash scripts/dev/bootstrap.sh
```

## References

- [mise documentation](https://mise.jdx.dev/)
- [mise lockfile](https://mise.jdx.dev/dev-tools/mise-lock.html)
- [mise-action](https://github.com/jdx/mise-action)
- [mise bootstrap / dotfiles](https://mise.jdx.dev/mise/bootstrap.html)

CI smoke: `.github/workflows/dev-env-smoke.yml` runs on `hobo` runners (docker-out-of-docker), so its clean-container job checks out submodules and tar-streams the checkout into `node:24-bookworm` instead of bind-mounting it. It runs `ci-runner-preflight` first, so a host whose docker data root is low on space is pruned before the container's install fills it. The preflight's `actions/cache` pin is listed for this workflow in `.github/workflows/actions.lock`.

## Run the locked tools without the mise wrapper

`mise exec` and the shims resolve the config on every call, about 13 ms each with
the pinned mise. A session that starts many short commands can put the real
executables on `PATH` once, from the repository root:

```bash
export PATH="$(mise bin-paths | paste -sd: -):$PATH"
```

Each command then starts directly. Run it again after switching branches or
changing pins. No Nix installation is needed for any HoBo tool.

## Git performance

Devcontainer creation and cloud setup run `scripts/dev/bootstrap.sh`, including
`--project-only`. Devcontainer restarts and the local pnpm prepare hook also run the same Git setup.
Bootstrap applies Git defaults after any dotfiles installation so global preferences take precedence.
For a prebuilt workspace, run `bash scripts/dev/setup-git-performance.sh` from the
repository root. This affects subsequent Git operations, including branch
switches. The initial clone has already happened by then.

- `checkout.workers=0` lets Git choose parallelism from the available CPUs.
- `core.untrackedCache=true` speeds up repeated status checks after Git verifies
  directory modification times. The first probe takes about five seconds.
- Full clones build a split commit graph with changed-path filters for history
  queries. `fetch.writeCommitGraph=true` keeps the graph current on fetch.

Setup fills in missing settings in the repository and preserves existing
preferences. To disable parallel checkout or the cache, run
`git config --local checkout.workers 1` or `git config --local core.untrackedCache false`.
To stop graph updates, set `git config --local fetch.writeCommitGraph false`.

### Quick reviews

Fetch the revision first if necessary. Read a tracked file or search the commit
directly without creating a worktree. Run these examples from the repository root.

```bash
git show origin/main:docs/development/mise.md
git show origin/main:scripts/dev/setup-git-performance.sh origin/main:.devcontainer/post-start.sh
git grep -nF sparse-review origin/main -- scripts/dev docs/development
```

For several files, one `git show` concatenates their contents in argument order
without file headers. Use `-F` with `git grep` for literal strings. Omit the path
list for a repository-wide search of that commit. An explicit revision excludes local edits.

### Sparse review worktrees

Use `git sparse-review <new-path> <ref> <directory>...` for a focused review
without switching your current branch or populating the whole repository.
Setup registers the alias locally unless Git already has a definition.
For an existing checkout, run `bash scripts/dev/setup-git-performance.sh`
from the root. Check the installed definition with
`git config --show-origin --get alias.sparse-review`.

Pass all known directories at creation time. If the scope expands, add the new
directories in one call to avoid repeated worktree updates.

Pick a new, writable path next to your checkout. In a container you can use a
directory under `/tmp` for a short review and remove it before rebuilding the
container.

```bash
git sparse-review ../hobo-review origin/main docs/development .devcontainer
git -C ../hobo-review sparse-checkout list
git -C ../hobo-review sparse-checkout add scripts/dev scripts/test
git -C ../hobo-review status --short
git worktree remove ../hobo-review
```

The destination is relative to your current directory. The selected directories
are relative to the repository root at the requested commit. Quote directory
names with shell metacharacters, such as `'lib[dev]'`, to select them literally.
Git creates a
detached worktree with a sparse index and includes `.githooks`, root files and
files in ancestor directories. It shares Git objects with the original checkout.

Missing files can make searches and checks incomplete. Use a full worktree for
workspace installation, builds, tests and commits. To keep edits, create a branch
in the review tree and run `git sparse-checkout disable` there before normal
workspace setup. Check for changes before removal and keep any uncommitted work.
