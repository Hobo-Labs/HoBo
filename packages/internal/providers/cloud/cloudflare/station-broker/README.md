# HoBo Cloudflare CORS relay (Temporary Accounts)

Browser entry for stamping Environment Stations **on static hosts** (GitHub
Pages). Fixes CORS: browsers cannot read `api.cloudflare.com` Temporary Accounts
responses, so this Worker runs Temporary Accounts **server-side** and returns
only `stationUrl` + `claimUrl` (never temporary `apiToken`).

The [Examples page](../../../../../../apps/site/README.md#running-and-claiming-apps)
uses the desktop companion for Cloudflare and doesn't call this relay.

## Auth model

**Temporary Accounts only.** Zero `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`.

```bash
# From repo root — unauthenticated Temporary Accounts REST
node --import ./scripts/lib/ts-loader.mts scripts/ops/bootstrap-cf-cors-relay.mts
```

Prints `relayUrl` + `claimUrl`. Send the static site's `POST /station` requests
to `relayUrl`. Open `claimUrl` in a browser to keep the relay
past ~60m (Cloudflare claim — not an API token in the repo).

Agents/CLI alternative: `deployTemporaryWithCf()` (`cf deploy --prebuilt --temporary-account`)
while **logged out**, using `CORS_RELAY_WORKER_MODULE` from `@hobo/cloud-cloudflare`.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/` | Liveness |
| `POST` | `/station` | Upload Environment Station onto the bootstrap Temporary Account |
| `OPTIONS` | `*` | CORS preflight for `*.github.io` / localhost |

Temporary Workers cannot nest Temporary Accounts (`worker_subrequest_blocked`).
Bootstrap materializes `TEMP_ACCOUNT_ID` / `TEMP_API_TOKEN` / `CLAIM_URL` into the
relay module so browser `POST /station` uploads Environment Stations onto that
same account via Workers Scripts API. Response never includes `apiToken`.

If Cloudflare returns edge error **1042** on `/station`, Temporary Workers are
blocked from managing sibling Workers Scripts on that account — open the `claimUrl`, or provision stations with
`provisionTemporaryEnvironmentStation` / `cf deploy --temporary-account` from an
agent (still zero permanent secrets).

## Limits

- Cloudflare temporary-account rate limits.
- Unclaimed relay ~60m TTL; claim for durability.
- Station bootstrap only — no Bindle / OpenSaaS apps.
