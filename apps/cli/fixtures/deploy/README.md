# Deploy fixtures (provider defaults)

The known-good platform entry artifact used by `@hobo/cli`'s Cloudflare deploy
provider (`createCloudflareDeployProvider`).

These are **not** part of the `examples/hello-bindle` source tree. Hello-bindle is
a barebones bindle (`src/` + tests only). Live deploy lanes and provider defaults
point here so examples stay free of deploy/boilerplate folders.

| Path | Used by |
|------|---------|
| `cloudflare/worker.mjs` | Cloudflare Workers Script Upload default module |

Override via the `workerModulePath` option when a bindle ships its own artifacts.
