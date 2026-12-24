# Anonymous hosting acceptance

This explicit live lane exercises the shipped SDKs for Cloudflare temporary
accounts, Neon claimable Postgres, Upstash temporary Redis, Prisma temporary
Postgres, Netlify Drop and Lakebed anonymous capsules. It creates provider
resources. It is separate from default PR and agent checks.

```sh
node --import ./scripts/lib/ts-loader.mts scripts/ops/hosting-anonymous-acceptance.mts \
  --provider=neon --state-dir=/absolute/private/path/hosting-acceptance
```

Select one of `cloudflare`, `neon`, `upstash`, `prisma-postgres`, `netlify` or
`lakebed`. Reuse the same state directory for the run. The directory must be
outside the checkout. If the host requires an outbound proxy, set
`NODE_USE_ENV_PROXY=1`; TLS verification stays enabled.

The lane creates one stable UUID and claims each provider's allocation in the
actual SQLite mutation journal before sending. Competing processes and reopened
runs cannot repeat an acknowledged or uncertain allocation. A crash before or
after a network write keeps its outcome uncertain. There is no automatic reset
or fresh-key retry. Do not replace the state directory to resolve a lost reply.
The private, versioned 256-bit host key is persisted beside the run identity.
Native bearer keys are HMAC-derived from that private key and deployment scope;
the public run UUID cannot reproduce them. Preserve the host key with the private
response custody when resuming or investigating a run.

Provider replies, claim URLs, database credentials and subprocess output are
saved immediately in the private directory with mode 0600 under directories
with mode 0700. Only hashed resource identities and bounded status facts reach
stdout. Private evidence remains available when an output parser changes.
SQLite contains mutation metadata, not HTTP bodies or credentials. CLI children
use pinned packages and isolated login/configuration directories.

| Provider | Acceptance performed | Cleanup evidence |
|---|---|---|
| Cloudflare | Native temporary account; generic Worker resolver creates a custom artifact; independent native artifact hash/readiness and HTTP body marker | Generic Worker DELETE followed by independent provider absence read; temporary account retirement remains separate |
| Neon | Native create and independent GET; SQL-over-HTTP `SELECT 1 AS hobo_validation` with exact result validation | Native expiry recorded; expiry does not prove retirement |
| Upstash | Native create through the actual driver and custody; REST `PING`; read-only GET metrics | Native expiry recorded; anonymous API has no delete operation |
| Prisma | Actual pinned `create-db@1.2.1` CLI with requested 30-minute TTL | CLI expiry uses its local clock; no provider retirement or SQL acceptance is inferred |
| Netlify | Actual pinned anonymous CLI; password form and origin-scoped cookie; served body marker | Claim window is documented separately; no deletion or final usage is inferred |
| Lakebed | Actual pinned `lakebed@0.0.41` CLI; native expiry; served `/health` body marker | Native expiry recorded; no deletion or final usage is inferred |

A completed allocation is distinct from a validated data plane. The command
exits nonzero for an uncertain outcome or unvalidated serving probe. Prisma's
provision-only result remains explicitly unvalidated. Neither an elapsed TTL,
a rejected credential nor a missing endpoint releases financial exposure.
Providers without an anonymous temporary API require authenticated live
acceptance in their own isolated account; this lane does not exercise them.

Offline validation makes no provider allocation:

```sh
node node_modules/vitest/vitest.mjs run scripts/test/hosting-anonymous-acceptance.test.ts
```

Those tests use actual SQLite connections, reopen, competing claims, private
file permissions, a real local HTTP allocation and secret-bearing lost replies.

# Live checkout targets

`checkout-live.mts` applies and removes the checkout example on AWS and
Cloudflare. It creates provider resources only with `--live` and owner-store
credentials. See the
[try-site guide](../../examples/try-site/README.md#run-checkout-on-two-live-hosts)
for prerequisites, evidence and cleanup.

# Shift live checkout traffic

`staging-cutover-demo.mts` moves traffic between the two deployed checkout
targets at one stable URL. It changes a Cloudflare load balancer and sends
requests to both hosts, so it needs the owner's approval first.

Rehearse it on loopback. This creates nothing and takes about three minutes:

```sh
pnpm run build -- --filter @hobo/cli
pnpm staging:cutover --probes-per-step=41
```

Add `--fail-canary` to fail the health check at 50% and confirm that traffic
returns to the first host within 60 seconds. It works only on loopback.

Add `--deny-recovery` instead to fail the same check and then refuse the
recovery. The run passes only when the refusal leaves recovery pending, no route
write follows it, and a control loop restarted from the checkpoint file also
writes nothing. Traffic stays split at 50% until cleanup restores the first
host. Cleanup is a separate step and is not counted as recovery.

Add `--stop-canary` to kill the canary's process at 50%. The rehearsal starts
each host as its own process, so requests really fail until traffic is back on
the first host. The run passes only when a request failed and none failed
outside that window. `fault` records when the process was stopped and how long
recovery took.

## Capture public evidence

```sh
pnpm run build -- --filter @hobo/cli
pnpm checkout:evidence --out=/absolute/path/checkout.json
```

This runs the loopback rehearsal twice, once as described below and once with
`--stop-canary`, in about two minutes. It needs a clean checkout, because the
file names the commit that produced it. The file holds only the fields in the
[evidence contract](../../examples/try-site/data-models/checkout_evidence.cue):
times, statuses, latency, demo prices and routing decisions. The contract has no
field for an endpoint, an account or a tenant, and only accepts a local run
without a bill. The command replays the file before it writes it. To check it
again, see the
[try-site guide](../../examples/try-site/README.md#replay-checkout-evidence-offline).

## What a run does

| Step | Synthetic budget | Expected result |
|---|---|---|
| Baseline | $5 cap, AWS costs $8 with an $8 credit | AWS keeps the traffic |
| Credit expires | $5 cap, AWS costs $8, the Worker costs $3 | Traffic moves to the Worker at 10%, 50% and 100% |
| Cap drops | $2 cap | HoBo refuses each request and sends none |
| Cleanup | none | The load balancer returns to 100% AWS |

HoBo's admission inside the run enforces the refusal. The load balancer keeps
its last route, so other clients of the URL still reach a host during that step.

The shift starts only after ten requests in a row at the stable URL reach AWS.
Each stage must also show the Worker answering at the stable URL. A pool whose
health Cloudflare does not know yet gets up to two minutes to report. A failed health
check or a failed request at the stable URL returns traffic to AWS. Cleanup
passes only when ten requests in a row reach AWS again. Ctrl-C, `SIGTERM` and a closed
terminal stop the ramp and still restore the route. If the process is killed or
prints `THE ROUTE WAS NOT RESTORED`, set the load balancer back to the AWS pool
by hand before you remove a target.

## Inputs for a live run

First deploy both targets with `checkout-live.mts apply` and keep its private
state directory. The run refuses targets that expire before it
could finish, about 62 minutes at 41 probes a step. Then prepare:

- A Cloudflare zone with Load Balancing.
- A load balancer used only for the checkout hostname. The run replaces its
  whole configuration, so settings such as session affinity, TTL and custom
  rules return to Cloudflare's defaults. The previous configuration is saved
  first in a private `load-balancer-*.json` file, and is not put back, also
  when the run fails.
- One pool per target. Each needs a health monitor for `/checkout` and a Host
  header override with the target's own hostname.
- `owner://CLOUDFLARE_API_TOKEN` in the owner's store, with permission to edit
  load balancers in that zone and read pools in that account.

| Setting | Value |
|---|---|
| `CLOUDFLARE_ZONE_ID`, `CLOUDFLARE_ACCOUNT_ID` | The zone and account |
| `HOBO_STAGING_LOAD_BALANCER_ID` | The load balancer |
| `HOBO_STAGING_POOL_AWS`, `HOBO_STAGING_POOL_CLOUDFLARE` | The two pools |
| `HOBO_STAGING_PROBE_URL` | `https://<checkout hostname>/checkout` |

```sh
pnpm staging:cutover --provider=cloudflare --live \
  --checkout-state=/absolute/private/path/checkout --allowance-usd=11
```

The run reads both endpoints from `checkout-teardown.json` in the state
directory. It refuses a state that is not live, has expired or records another
checkout revision. `--allowance-usd` must cover the amount reserved there. It is
an admission check and does not cap what the providers bill. Load Balancing has
its own charge, which the run does not estimate.

After the run, remove the targets with `checkout-live.mts cleanup`. The cutover
does not delete the load balancer, the pools or the monitors.

## Evidence

Evidence goes to `.hobo/staging-cutover/`, or to `--evidence-dir`. The report
records each decision, the policy approval, health observations, every request,
and the versions, failures and latency at each stage. Refusals are counted apart
from availability. Requests sent while a route change is being applied are
listed as `transition`. Billed costs are `null` until the provider's invoice.

`journal` links the report to the routing state. It names the private
`checkpoint-*.json` file and lists every checkpoint with its state version, plan,
phase, percentage and SHA-256. The file keeps only the newest checkpoint, so its
digest matches the last entry. `journal.routeWrites` lists the control loop's
route writes in order; the first route and cleanup are not included. Match plan
IDs with `facts` to follow one change. `recoveryDenial` is `null` unless the run
used `--deny-recovery`.

`execution` is `live` only when the run used the real network, `emulated` for
fake transports and `local-loopback` for the rehearsal. Endpoints, hostnames,
Cloudflare identifiers and the token are replaced with `[private]`. The
`checkpoint-*.json` and `load-balancer-*.json` files next to the report hold
those values; keep them private.

| Exit code | Meaning |
|---|---|
| 0 | Every check passed |
| 1 | Invalid arguments or an unexpected error |
| 2 | A gate refused the run before it changed the route |
| 3 | A check failed |
| 4 | At least one request failed |

Test the hosted path offline:

```sh
pnpm exec vitest run scripts/test/staging-cutover-demo.test.ts
```
