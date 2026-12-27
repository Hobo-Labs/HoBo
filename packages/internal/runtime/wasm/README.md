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

For local deployments, `hobo up` sets up hosting automatically. Run
`hobo doctor` to check Wasmtime availability. The host gives Wasmtime a loopback address with port zero and reads the
assigned port from its startup message with a 30-second deadline. Startup
does not invoke the guest. Dependencies start before private components,
in batches of two. Handler order follows declaration order. A failed batch
closes every sandbox that started.

The default compiler remains Cranelift. For startup-sensitive workloads
set `HOBO_WASM_COMPILER=winch` in the host environment. An explicit
`createWasmRuntimeHost({ compiler: "cranelift" })` or `"winch"` setting
takes precedence. On supported machines, Winch trades execution speed and
Wasm feature coverage for faster cold compilation. Winch can reject modules
that use tail calls. Both compilers retain the same network restrictions.

Generated guests apply
`x-hobo-bindle-env` and per-key mesh headers to `process.env` before the
application fetch handler runs.
Those headers reach the guest only from the bare-metal mesh router, which
mints them with `mintReservedHeaders` from `@hobo/core/reserved-headers` and
strips every reserved header a caller sent; `invoke` forwards the router's
headers unchanged. The guest applies them (`meshEnvFrom` in `src/mesh-env.ts`) only
when the request authority is a loopback address with a port, so a page that
reaches the guest's port through DNS rebinding cannot set its environment.
`test/mesh-env.test.ts` boots a real guest and checks both paths.

Componentized guests are cached under `$HOBO_HOME/sandboxes/<resource>/<digest>`.
The digest covers the resource, guest bytes, compiler entry and version,
componentization flags and vendored WIT files. A fixed work directory uses
the same digest in its completion marker. Reuse also checks the output size
and modification time. These metadata checks assume a trusted local cache.
A fixed work directory also checks the SHA-256 digest of the component
to detect replacements with identical size and modification time.
A cache hit restores a missing or changed `guest.mjs` from the requested
source bytes without running the compiler again.
Concurrent requests for the same build share a compiler process. For dynamic
guests in the default cache, processes sharing a local HoBo home also
coordinate misses. A waiter verifies the completed entry before reuse.
If the writer exits or exceeds the compiler timeout, a waiter can compile
independently. A claim alone never certifies the output. Distinct
builds targeting one directory run in sequence within the host process.
Each cache miss uses private source and output paths so overlapping builds
cannot compile each other’s input. The published paths in a fixed work
directory are shared. Use separate directories to retain both outputs.
Bundling passes bytes directly to the cache without an intermediate file.
`jco componentize` gets its WIT directory and output bound to their options
(`--wit=<dir>`, `--out=<file>`) and the guest after `--`, and `wasmtime serve`
gets the component after `--`, so a path starting with `-` is never read as a
flag.

## Constant HTTP responses

For a standalone private module that only returns a fixed string from
`new Response("…")`, the packaged compiler can emit a WASI HTTP component
directly. This includes default functions and named `app`, `handler` and
`fetch` functions. Arrows may use an expression or a single return statement.
Object `fetch` methods and arrows also qualify. Each handler must have no
parameter or an unused `req` or `request` parameter. The component
constructs the response through the vendored
proxy world, with UTF-8 byte length and a plain-text content type. The
component uses one 64 KiB memory page and accepts bodies up to 32 KiB. The
cache digest includes the generated WebAssembly text. Code that uses request
data, mesh variables, custom response options or other module logic stays on
the JavaScript path. This includes value imports with unused bindings, since
loading the imported module can run code.
Prebuilt components, explicit guest scripts and external compilers keep
their existing behavior.

## Toolchain resolution

`ensureWasmtimeBinary` resolves in order: explicit `binPath`, `HOBO_WASMTIME_BIN`,
`$HOBO_HOME/tools/wasmtime`, `PATH`, then downloads the pinned release into
`$HOBO_HOME/tools` (atomic temp-file + rename, so concurrent ensures never see a
partial binary). `WASMTIME_ARCHIVES` pins the sha256 of the release archive for
each supported platform (`x86_64`/`aarch64` on Linux and macOS). The download goes
through `fetchPinned` from `@hobo/core/fetch-pinned` and is
refused before extraction when its digest differs, and on any platform without
a pin; there, install Wasmtime yourself and set `HOBO_WASMTIME_BIN`.
`defaultHoboHome(env)` is `resolveHoboHome` from `@hobo/core/hobo-home`.
Tests share one warm cache: `test/wasmtime-global-setup.ts`
(vitest `globalSetup` in the root `vitest.config.ts`) pre-installs wasmtime once
into a per-user cache shared by every worktree (the directory `HOBO_TEST_TOOLS_HOME`
names, else `$XDG_CACHE_HOME/hobo-test-tools` when that is an absolute path, else
`.cache/hobo-test-tools` under the account's own home directory, read from the account
record so a run given a throwaway `HOME` still finds it) and exports `HOBO_WASMTIME_BIN`, so tests using
throwaway HOBO_HOME dirs don't re-download per test under parallel sweeps. A global
setup runs in vitest's main process, before any per-file home is set, so it never
installs into the default HoBo home.
The setup loads the sandbox only when the binary is unset. On a clean checkout,
other packages can start tests before the sandbox dependencies are built.
If warm-up fails, tests that use Wasmtime still resolve the binary themselves.

The JavaScript component toolchain (`jco` and its componentize-js, wasm-tools and
binaryen closure) is a HoBo plugin. `resolveJcoTool` uses
`$HOBO_HOME/plugins/wasm-toolchain/node_modules/@bytecodealliance/jco` when that
plugin is installed and otherwise `@hobo/cli`'s own `@bytecodealliance/jco`
dependency, and reports which (`source: "plugin" | "package"`). Release images
that leave the toolchain out read it from the plugin directory.

The vendored `wit/wasi-http` interface is read from this package's own
`wit/` directory, next to `dist/` or `src/`. Tests that need repository files
outside the package, such as `examples/hello-bindle`, reach them through
`repoPath` from `@hobo/repo-root`.

## Runtime host contract

`contracts/runtime-wasm-host.pact.json` records what the composition root
relies on: a ready toolchain, the Wasmtime process boundary of a private serve
and the refusal of a missing dependency source.
`test/runtime-wasm-host.pact.test.ts` replays it against
`createWasmRuntimeHost`.

## Architecture rules

Parse, don't validate: WIT/component inputs cross one parser boundary at the
Wasm host and become derived types (parsed component refs, capability grants);
the host never passes raw descriptor DTOs into the runtime core.

The literal-response compiler loads `@bytecodealliance/jco` on demand. Keep the
package name in the import expression so CI can trace the dependency from the
shared test setup without scheduling unrelated jobs.

## Guest environment regression gate

The generated WASI entry parses the `x-hobo-bindle-env` JSON object with
self-contained guards; it cannot reference TypeScript host-only helper names.
`apps/cli/test/wasm-guest-generic.test.ts` componentizes and executes a guest
in Wasmtime and checks tenant environment injection. This is an execution gate
beyond the runtime's TypeScript build: template contents are compiled separately
by esbuild and jco. No Protobuf, CUE, or WIT record changes are introduced.

This package keeps its own `src/json.ts` instead of importing `@hobo/core/json`: the shared Vitest setup loads `src/sandbox.ts` from source before turbo has rebuilt the kernel in CI lanes that do not depend on it, so a kernel subpath import would resolve against a stale `dist/`.

## Testing

The package `typecheck` covers every file under `test/`.
