# hello-bindle

Barebones HoBo hello-world: private `api` + public `web`.

```ts
// src/bindle.ts — one line to set, two .with() to inject
const campEnv = env({ GREETING_PREFIX: "howdy", APP_TITLE: "howdy" });

export default bindle("hello-bindle", (b) => {
  const a = b.api(honoEntrypoint(api)).with(campEnv);
  const w = b.web(honoEntrypoint(web)).with(campEnv).dependsOn(a);
  return { api: a, web: w };
});
```

`api` reads `GREETING_PREFIX`; `web` reads `APP_TITLE`. When you `hobo up` / `hobo dev`,
outputs say **howdy** (not the process defaults) — proof the camp is running the apps.

| File | Role |
|------|------|
| `src/api.ts` | Hono `GET /hello` (also compiled to wasm for the `wasm` component host) |
| `src/webapp.ts` | Hono `GET /` → calls api via `services__api__http__0` |
| `src/bindle.ts` | Topology + `env()` injection (api private, web public) |
| `test/` | Golden definition + collected `hobo.manifest/v1`, plus handler smoke |
| `@hobo/adapter-hono` | Shared package: Hono → bindle entrypoint |

Barebones on purpose: no `contracts/`, `data-models/`, `deploy/`, or fixture trees in this example.
Generated wasm/sandbox outputs live under `$HOBO_HOME` (default `~/.hobo`) or a project-local `.hobo/` (gitignored) — never committed.

No separate wasm guest file — `hobo` bundles `src/api.ts` into a wasi:http component when `componentHost=wasm`.
Cloud/Vercel deploy defaults ship as package fixtures under `apps/hobo/fixtures/deploy/`.

## Run

This example **does** `hobo up` / `hobo dev` on the local lane. `pnpm hobo`
(the root script) builds `@hobo/hobo` + `@hobo/adapter-hono` on first use.
After installing dependencies as described in the [root quickstart](../../README.md#quickstart), run:

```bash
pnpm hobo dev --cwd examples/hello-bindle --serve
```

Open the printed local URL (normally `http://127.0.0.1:4000/?name=HoBo`)
to see `howdy, HoBo`. Press Ctrl-C to stop the server. `--serve` also keeps
the server running in a non-interactive terminal; without it, a non-interactive
invocation probes once and exits. In another terminal, run the example tests:

```bash
pnpm --filter @hobo/example-hello-bindle test
```

(`hobo yard init` is not needed — the composed lane initializes its own Yard.
`pnpm --filter @hobo/hobo exec hobo …` does **not** work: pnpm never links a
package's own bin into its own `node_modules/.bin`.)
