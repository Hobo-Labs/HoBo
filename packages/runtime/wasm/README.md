# `@hobo/runtime-wasm`

Camp **component host** backend for `componentHost=wasm`.

Private bindle components are componentized to wasi:http/proxy `.wasm` and run in
real **Wasmtime OS-process sandboxes**. Public web stays process-local (wired by
`@hobo/cli`).

```ts
import { createWasmRuntimeHost, ensureWasmRuntime } from "@hobo/runtime-wasm";

const host = createWasmRuntimeHost();
await host.ensure({ hoboHome: process.env.HOBO_HOME! });
const privateServe = await host.servePrivate({
  hoboHome,
  projectDir,
  privateComponents: [{ resourceName: "api", projectDir }],
});
```

Wired by the composition root (`hobo yard init --host wasm`). Generated guests
apply `x-hobo-bindle-env` and per-key mesh headers to `process.env` before the
application fetch handler runs.

## Toolchain resolution

`ensureWasmtimeBinary` resolves in order: explicit `binPath`, `HOBO_WASMTIME_BIN`,
`$HOBO_HOME/tools/wasmtime`, `PATH`, then downloads the pinned release into
`$HOBO_HOME/tools` (atomic temp-file + rename, so concurrent ensures never see a
partial binary). `defaultHoboHome(env)` is `resolveHoboHome` from `@hobo/core/hobo-home`.
Tests share one warm cache: `test/wasmtime-global-setup.ts`
(vitest `globalSetup` in the root `vitest.config.ts`) pre-installs wasmtime once
into a per-user cache shared by every worktree (the directory `HOBO_TEST_TOOLS_HOME`
names, else `$XDG_CACHE_HOME/hobo-test-tools` when that is an absolute path, else
`.cache/hobo-test-tools` under the account's own home directory, read from the account
record so a run given a throwaway `HOME` still finds it) and exports `HOBO_WASMTIME_BIN`, so tests using
throwaway HOBO_HOME dirs don't re-download per test under parallel sweeps. A global
setup runs in vitest's main process, before any per-file home is set, so it never
installs into the default HoBo home.

## Architecture rules

Parse, don't validate: WIT/component inputs cross one parser boundary at the
Wasm host and become derived types (parsed component refs, capability grants);
the host never passes raw descriptor DTOs into the runtime core.

## Guest environment regression gate

The generated WASI entry parses the `x-hobo-bindle-env` JSON object with
self-contained guards; it cannot reference TypeScript host-only helper names.
`apps/cli/test/wasm-guest-generic.test.ts` componentizes and executes a guest
in Wasmtime and checks tenant environment injection. This is an execution gate
beyond the runtime's TypeScript build: template contents are compiled separately
by esbuild and jco. No Protobuf, CUE, or WIT record changes are introduced.
