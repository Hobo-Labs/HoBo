# @hobo/app-build

The application build engine accepts a project directory, target runtime and
source date epoch. It verifies generated output, prepares Node application
artifacts or declared services, and writes the build manifest. The output
contracts live in `data-models/`. The published commands SDK bundles this
private workspace. Manifest JSON is written with sorted keys into
null-prototype records, so a key named `__proto__` is kept as data.

The commands package owns argument parsing, exit codes, remediation and
deployment handoff. Its loader uses the same project path checks and source
snapshots as the build engine. Codegen owns the compiler and generated tree.

Adjacent container services build in groups of up to four in sorted service
order. Each group
finishes before the next service starts. If any build fails, the first
error in service order wins and the previous generated tree stays intact.

Container services use gzip level 4 for OCI export through Docker Buildx or
`buildctl`. Both rewrite timestamps using the source date epoch. The build
checks layer digests and uncompressed diff IDs before accepting an archive.
Within one archive, validation hashes each distinct blob once and decompresses
each shared gzip layer once. Every layer reference still has to match its
declared size, supported encoding and root filesystem diff ID.

## Verification

Build tests exercise manifest parsing, container output, the componentizer
contract and the real WebAssembly build. The real toolchain passes process
streams to Wizer, so Vitest uses its fork pool for this workspace. The test
calls `runBuild` directly and verifies the bytes and digest on disk. A build
without an injected `componentize` function always uses the real toolchain and
fails when it is unavailable.
The componentizer contract test finds the shared hello-bindle fixture with
`repoPath` from `@hobo/repo-root`.

A build first recovers pending writes. A missing required TypeScript imprint
manifest is sufficient evidence of drift. When the manifest exists the engine
regenerates and compares the outputs. Custom engines always use the full
comparison. The CLI's `codegen --check` retains the complete drift report.

Its Vitest configs import the shared settings from the root `vitest.config.ts`
or `vitest.core.config.ts`, never from the repository's `scripts/` through `../`.

The package `typecheck` covers every file under `test/`.
