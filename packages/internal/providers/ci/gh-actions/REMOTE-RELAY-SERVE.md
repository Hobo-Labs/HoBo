# Remote CI relay (`hobo ci serve` and container deploy)

Use a dedicated relay partition for shared team environments, CD, and
production-style CI. The relay runs under **`hobo ci serve`**, in a checkout
or in the HoBo CLI image that the [`deploy/`](deploy/README.md) manifests run.
`hobo ci serve` opens the owner's secret store and hands the relay its App key
and webhook secret in memory; started any other way without them, the relay
refuses to start and names `hobo ci serve`.

## Public origin vs listen address

GitHub webhooks and runner callbacks must target the **public HTTPS origin**
(`relayOrigin` in `.hobo/ci.json` for the selected `--environment`). The relay
process listens on **`--host`** / **`--port`** (or `HOBO_CI_HOST` /
`HOBO_CI_PORT`), which can differ when TLS terminates at a reverse proxy.

```sh
hobo ci serve \
  --environment production \
  --host 0.0.0.0 --port 8787 \
  --origin https://ci.example.com \
  --trust-proxy
```

`--origin` must match the environment’s `relayOrigin` (also accepted:
`--base-url`, `--url`, `--endpoint`). A mismatch is rejected before bind.

## Secrets (never logged)

`hobo ci serve` reads these from the owner's secret store, which `hobo ci up`
fills when it connects GitHub:

| Store entry | Purpose |
| --- | --- |
| `HOBO_CI_GITHUB_APP_ID` | GitHub App id |
| `HOBO_CI_GITHUB_APP_PRIVATE_KEY` | App private key PEM |
| `HOBO_CI_WEBHOOK_SECRET` | GitHub webhook HMAC |
| `HOBO_CI_INGRESS_FORWARD_SECRET` | Optional HMAC for ingress → relay forwards |

The relay reads no key or secret file, and refuses `HOBO_CI_WEBHOOK_SECRET` or
`HOBO_CI_INGRESS_FORWARD_SECRET` in its environment. Remote binds require real
App credentials from the store; a loopback bind with no stored connection runs on
a throwaway key held in memory.

## Reverse proxy and ingress forwarding

**Direct GitHub delivery:** point the App webhook URL at
`https://ci.example.com/ci/engines/gh-actions/github/webhooks`. The root
`/ci/github/webhooks` serves the same route. A delivery is committed to the relay's
inbox before it is acknowledged with `{"status":"accepted"}`, and the worker
tick reserves and dispatches it; GitHub's `X-GitHub-Delivery` header is required.

**Central ingress:** run the stateless
[`createWebhookIngressHandler`](src/webhook-ingress.ts) in front of multiple
relays. It verifies the GitHub signature, loads `.hobo/ci.json` at the event
commit, selects the environment, and POSTs to the relay with
`X-Hobo-Ingress-Forward: sha256=…` over the raw body. The relay verifies that
HMAC with the owner-store entry `HOBO_CI_INGRESS_FORWARD_SECRET` and skips the
GitHub signature on that path.

Set **`--trust-proxy`** (or `HOBO_CI_TRUST_PROXY=1`) when the relay sits behind
a TLS terminator that sets `X-Forwarded-Proto`. If the header is present and not
`https`, webhook intake returns 403.

## Health, readiness, shutdown

| Path | Meaning |
| --- | --- |
| `GET /healthz` | Process liveness |
| `GET /readyz` | Partition readiness (per-engine map when stubs are enabled) |

SIGINT/SIGTERM start a drain: readiness fails, in-flight HTTP completes within
the configured timeout, SQLite closes, partition lock releases.

Structured JSON lines are written on serve start (`serve.starting`, `serve.ready`)
and from the relay service (`service.started`, `service.draining`, …). A request
the relay refuses with a fixed 503 body also writes one `hobo_ci_*` JSON line to
stderr; see the [failure log](../../../../../apps/relay/README.md#failure-log).

## Container image

Run the HoBo CLI image as documented in [`deploy/README.md`](deploy/README.md):
its entrypoint is `hobo ci serve`, `HOBO_CI_PUBLIC_URL` becomes `--origin`, and
no secret is mounted. Route your ingress or Caddy/nginx reverse proxy to the
container’s listen port. Store `HOBO_CI_INGRESS_FORWARD_SECRET` in the owner's
secret store when using a shared webhook ingress.
