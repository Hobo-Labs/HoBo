# Try-site examples

The Welcome page on the [Examples page](https://hobo-labs.github.io/HoBo/examples/)
runs the `hello-world` app in this folder, and Nod is the default interactive
example on that page. Each
`apps/<id>/` folder owns display metadata, a Bindle definition with its
executable runtime routes, and sparse deployment policy. `yards.json` lists the hosting targets in the generated catalog. The [Station module](station.deploy.ts) imports the executable Yards.

## Describe an app once

Each file in `listings/` describes one app on the Examples page: what it does,
where its data goes, what it needs, how to set it up and where it can run.
`loadAppCatalog` in [`app-catalog.ts`](app-catalog.ts) reads them all and returns
one catalog with `schemaVersion` `hobo.app-catalog/v1`. The same files always
give the same bytes.

To add an app, copy a listing and change every field. The
[schema](data-models/app_catalog.cue) defines the format, and
[`app_backends.cue`](data-models/app_backends.cue) defines its backends. An app
that works with several recipes lists them all in `recipes` and still counts as
one app.

- **Say only what was measured.** Use `"status": "not-tested"` for
  `minimumResources` until a run on that size is recorded.
- **Record evidence for each target.** `evidence` says how the target runs the
  app and whether people can use it. The catalog sets `deploy` to `false` when
  availability is `unknown` or `unsupported`. A listing can’t set `deploy`.
- **Refer to credentials, never paste them.** Use `owner://NAME`.
  With `"scope": "per-install"`, each install adds its own prefix, so
  look for an entry that ends in `_NAME`.
- **Say what each backend does for this app.** `backends` is optional. Each
  backend answers for SQL, sign-in, files and realtime. `live` means the app ran
  on the hosted service and `local` means it ran on a computer you control. Both
  need the date and software versions of that run. `planned` and `unsupported`
  need the next step. Every answer links to the page it came from and the day it
  was read.
- **Show developers how it behaves.** `developer` is optional. It holds the
  start and cleanup commands, the expected answers, at least one failure with its
  fix, the cost and what limits a move to another provider. The catalog adds the
  claim deadline and cleanup of each recipe the app lists.
- **List what a target runs from.** `source` names each file behind one target:
  the app, the code that opens it and the `package.json` that pins its tools. The
  catalog hashes them into the target’s `version`, so a change there means the
  last test no longer counts. A target needs `source` before it can have a
  recorded run. Folders aren’t accepted, because a stray local file would change
  the version.

The catalog refuses a repeated app id, page anchor or backend, a recipe that
HoBo doesn’t ship, a pasted credential, a support page or heading that doesn’t
exist, and any other schema version. Each problem names the file and the field:

```text
examples/try-site/listings/nod.json#/recipes/0 names no shipped recipe: recipe.example.missing/v1
```

### Record a test run

One test of one app on one target is kept in `test-runs/<app>.<target>.json`.
[`recordAppRun`](app-run.ts) starts the app, probes it, tries the first use, then
tries backup and restore, and always cleans up. The
[record](../../packages/internal/core/kernel/README.md) says for each step
whether it passed, failed, never ran or doesn’t apply. It also keeps the commit,
the artifacts by digest and the memory and CPU range that was measured. Error
text stays on the machine that ran the test.

- **Runs aren’t shared.** The catalog matches a run to its target, mode and
  version. It has no clock, so the page decides whether a run is out of date.
- **A live label needs a full live run.** Its probe, first use and cleanup must
  all pass. Never write `evidence.run` in a listing.
- **Only public facts go in.** The catalog refuses an artifact without a digest,
  markup, extra fields and anything that looks like a credential.

These records describe an example on a target. Whether a hosted Nod release is
approved is a separate record,
[`public-release.json`](../nod/src/public-release.json).

## Apps from contributors

Each `community/<id>/` folder holds one app from someone outside HoBo: a
`listing.json` in the [contributed app format](../../packages/internal/manifest/contribution/README.md)
and the app's own files. [`community-starter/`](community-starter) is a complete
example to copy.

The catalog keeps these apps in a separate `community` list, so a contributor
can't add an app as HoBo's own. It reads the files that Git would share and
never runs them. It refuses a link, a missing folder, an ID that differs from
the folder's name, and an ID or page address that another app has.

A community app is never verified. The catalog refuses a `test-runs/` file for
one, because whoever sends an app could write that file too. To verify an app,
HoBo has to take it over as one of its own listings and record the run itself.

## Environment Station authoring (Pool Code)

Pool Code imports each selected target that supplies a configured deployment module. Targets that run through the preview runtime display their preview status.

```ts
import { defineStation } from "@hobo/stations/yard";
import cloudflare from "./yards/cloudflare.deploy.js";

export default defineStation("examples", {
  yards: [cloudflare],
});
```

Station authors import configured Yard objects. A provider package owns its Alchemy provider layer and the mappings from Bindle primitives to its resources. This workspace also contains catalog entries used by the Examples site. [Station declaration](station.deploy.ts) · [Yard modules](yards/)

## Route checkout by budget

From the repository root, run `pnpm --filter @hobo/example-try-site routing:demo` with Docker running. The [checkout Station](checkout.station.ts) imports the [AWS Yard](checkout/aws-yard.ts) and [Cloudflare Yard](checkout/cloudflare-yard.ts). Each maps the same [checkout Bindle](checkout/application.ts) to a different HTTP runtime. Alchemy deploys the Worker to workerd and the Lambda to the local AWS emulator. The command prints the deployment URLs and the greeting each selected service returns.

The price estimates and credits are test inputs, in monthly US dollars. With a $5 cap and $8 in credits, AWS has a net estimate of $0. When the credits expire, Cloudflare’s $3 estimate wins. Lower the cap to $2 and the gateway returns 503. Only `GET /checkout` can reach an upstream. The gateway checks readiness with `HEAD` and reuses each result for five seconds. Each request reapplies the current credit and cap. A healthy, affordable route stays in place unless switching would save at least $1 per month. A route that fails a health check or exceeds the cap loses that preference immediately. If all endpoints are unavailable, the gateway returns `503 no-healthy-offers`. If all healthy offers exceed the cap, it returns `503 budget-exhausted`. Both refusals send zero upstream GETs.

If an upstream GET fails after a successful probe, the gateway marks that host unavailable for five seconds. A transport failure or 5xx response allows one retry on the selector’s healthy, affordable fallback while the same budget is active. A policy refusal or 4xx response never triggers a retry. The [local HTTP test](test/budget-route.test.ts) changes readiness and counts requests using sample prices and a controlled clock.

Run `pnpm -C examples/try-site routing:demo --local --receipts` to print one JSON receipt per checkout GET. The `--local` option serves the checkout handler in process through a loopback gateway with the Station’s Yard prices. It needs no Docker daemon and provisions nothing. Omit `--local` to exercise the Alchemy emulators. The `--receipts` option replaces the gateway’s human-readable output with receipts in either mode. A retry has two attempts in one receipt. Their `source` distinguishes an upstream HTTP response from a transport failure reported as 502.

The local run with the supplied Yards produces these three decisions. Costs are monthly demo estimates.

| Cap | Reason | Upstream GETs | Result |
| --- | --- | --- | --- |
| $5 | `credits-preferred` | 1 | AWS 200 |
| $5 | `lowest-cost-within-budget` | 1 | Cloudflare 200 |
| $2 | `budget-exhausted` | 0 | Gateway 503 |

Pass a receipt callback as the third argument to `routeCheckout` or the fourth argument to `withCheckoutGateway` to inspect each completed checkout GET locally. Each receipt snapshots availability and credit-adjusted monthly estimates in millionths of a US dollar before forwarding. The selector’s reason explains the first choice or refusal. The attempts list records each upstream GET in order, including a failed read before a retry. The result gives the last attempted host and the HTTP status returned to the client. A refusal has an empty attempts list and no host. Custom Yards appear by Station position as `host-1`, `host-2` and so on. The receipt omits URLs, request data and response bodies. It adds no network calls.

If a deployment URL shows `unavailable`, the gateway excludes it. For local Lambda, find the Floci container with `docker ps` and inspect `docker logs <container>`. If it reports `No space left on device`, free space on Docker’s data volume so the emulator can stage the handler, then rerun the demo.

To try a different pool, remove a Yard from `checkout.station.ts` or import your own. The [team Yard fixture](test/fixtures/team-yard.ts) implements a third-party Alchemy resource. Its [integration test](test/budget-route.test.ts) deploys the resource, reads the resulting endpoint and checks how many requests arrive.

The [AWS Stack](checkout/aws.alchemy.run.ts) and [Cloudflare Stack](checkout/cloudflare.alchemy.run.ts) are also Alchemy entrypoints for accounts you control. Alchemy’s `plan` previews changes and `deploy` applies them with the selected profile and stage. [Alchemy CLI](https://alchemy.run/cli) · [Profiles](https://alchemy.run/environments/profiles)

## Temporary / agent stamps (no permanent tokens)

The Examples page runs both apps in the reader’s browser. It can also publish
copies to these targets.

| Target | What the reader needs | How the copy is published |
|---|---|---|
| Netlify | No account | From the browser through Netlify Drop |
| Cloudflare | The desktop companion | From the companion with a Temporary Account |
| Vercel | An access token | From the browser to the reader’s account |

The [site README](../../apps/site/README.md#running-and-claiming-apps) covers
routing rules, claim links and tokens. The Lakebed and Webernetes Yards in this
folder are not targets on the page. Railway has no anonymous deploy API.

Shared result shape: `hobo.temporary-environment-station/v1` (`@hobo/core`).

To add an example:

1. Copy an existing app folder and give `meta.json` a unique DNS-safe id.
2. Declare required Bindle capabilities and the exported executable `runtime`
   contract together in `app.ts`.
3. Keep policy sparse. Values merge as defaults → app policy → deployment
   policy; `maxReplicas` limits independent host previews and `maxConcurrent`
   only limits bootstrap workers. Redundancy and routing values are placement
   intent here; the static demo does not implement cross-host failover or mirroring.
4. To limit the targets in the catalog, select entries from `yards.json`. To add a deployment target, import a configured Yard object into the Station.
5. Run `pnpm --prefix examples/try-site test` and the site tests/build.

GitHub Pages never receives provider credentials.

## Maintenance

App definitions use typed component constructors, parsed dynamic modules, explicit Node types, and decorator metadata compatible with exact optional properties.

The app-definition test runs the repository's TypeScript loader, found through `repoPath` from [`@hobo/repo-root`](../../tools/repo-root).

## Compare network plans locally

From the repository root run the following commands with Node 24 and pnpm.

```sh
pnpm exec turbo run build --filter=@hobo/economics-backend-routing
node examples/try-site/apps/route-lab/compare.ts
```

Optionally pass a network request JSON file as the first argument. The console
runs locally and does not send traffic or apply infrastructure changes.
The included fixture models checkout in Frankfurt, Amsterdam and Paris.
Frankfurt and Amsterdam share transit. The required transit-loss scenario
therefore needs Paris. Fixed prices cover every reserved resource even
when its path carries no normal traffic. All prices are illustrative micros.

Try `objective latency`, then `budget 150`. Inspect the selected plan marked
with an asterisk, its alternatives, and the event-by-event traffic table.
Try `down transit-a` and then `down paris` to remove all available paths.
Use `up transit-a` or `reset` to recover. Change queue load with
`demand checkout 10`, link speed with `capacity paris-link 8`, or delay
with `latency paris-link 30`. Enter `quit` to exit.

The routing library owns the network CUE, Protobuf and solver checks.
Its Pact exercises the same planner used by the console. To certify the
fixture after building, run the following from the repository root with
Z3 available.

```sh
node packages/internal/economics/routing/model/prove.mts examples/try-site/apps/route-lab/network.json
```

### Replay checkout receipts offline

After building the checkout example, capture a local run and verify its
receipt sequence from the repository root.

```sh
node --import ./scripts/lib/ts-loader.mts examples/try-site/budget-route.ts --local --receipts > checkout.ndjson
node --import ./scripts/lib/ts-loader.mts examples/try-site/checkout-replay.ts checkout.ndjson
```

The replay recomputes selection from the recorded health flags, cap,
credit, and cost inputs. It checks retries and the final status against
the receipt. The checkout fixture switches stateless HTTP handlers and
uses demo prices. Replay reports billed cost as unknown and makes no
provider calls. The Nod server moves persistent conversations and files
through a separate migration procedure.

### Replay checkout evidence offline

A checkout evidence file records two local runs: a budget shift, and a canary
whose process was killed halfway. To replay one:

```sh
pnpm exec turbo run build --filter=@hobo/economics-backend-routing
node --import ./scripts/lib/ts-loader.mts examples/try-site/checkout-replay.ts checkout.json
```

The replay recomputes every routing decision from the recorded prices, credit
and cap. It derives the expected route changes from the health checks, and the
totals, latency and recovery time from the individual requests. It also checks
that each request happened while its recorded stage was active, and that every
route change follows a decision. It refuses a file in which any of these
differ. It loads no network module, so it cannot call a provider.

The [evidence contract](data-models/checkout_evidence.cue) allows only local
runs, synthetic prices and an unknown bill, and has no field for an endpoint or
an account. After changing it, run `pnpm run codegen` from the root. To capture a new file, see
[Capture public evidence](../../scripts/ops/README.md#capture-public-evidence).

### Recover failed emulator cleanup

The checkout deployment example writes `checkout-teardown.json` in its
private temporary state directory before each apply. If the process
stops during apply, `apply-pending` means a target may have been created.
After a confirmed apply, the target stays `teardown-pending` until
destruction succeeds. The `hobo.checkout-teardown/v2` ledger marks these
runs `local-emulator` and records the checkout revision. Its observed cost
stays `null` because an emulator has no bill.

On cleanup failure, keep the directory named in the error and use its
original stage and emulator configuration to retry destruction. Read the
ledger alongside Alchemy state. Keep both until the remaining targets
have been reconciled. A normal emulator run removes its private state.

### Run checkout on two live hosts

This opt-in run creates billable resources in your AWS and Cloudflare
accounts. Routine tests and CI never start it. Without `--live` or the
required credentials it reports `skipped` and creates nothing. A skipped
run is unverified.

Before the first run on macOS or Linux:

- Save `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
  `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in the owner store
  you chose with HoBo.
  `AWS_SESSION_TOKEN` is optional. The command reads them in memory and
  ignores shell variables with those names.
- Create Alchemy’s AWS assets bucket once per account and Region with
  `alchemy provider aws bootstrap`.
- Commit or remove every local change. The command builds the workspace
  packages it needs and records the commit it deploys.

```sh
node --import ./scripts/lib/ts-loader.mts scripts/ops/checkout-live.mts apply \
  --live --state-dir=/absolute/private/path/checkout-live \
  --aws-region=us-east-1 --allowance-usd=11 --expires-in-minutes=120
```

Use a new state directory outside the repository for each run. The
allowance must cover the Yards’ combined monthly estimates, $11 for the
supplied pair. This is an admission check on demo estimates. It does not
set a spending limit with either provider.

The command applies the AWS Yard and then the Cloudflare Yard. It then
checks the `HEAD`, `405` and `404` responses and sends 20 GETs to each
endpoint. Every GET must return the greeting and the expected
`x-checkout-revision`. A failed apply stops the run and leaves everything
already created in place for cleanup. Expiry is a deadline recorded in the
ledger. Nothing deletes the targets when it passes, so run cleanup even
after a failed apply:

```sh
node --import ./scripts/lib/ts-loader.mts scripts/ops/checkout-live.mts cleanup \
  --live --state-dir=/absolute/private/path/checkout-live --aws-region=us-east-1
```

Use the AWS and Cloudflare accounts and the Region from the apply. Cleanup
refuses any others, then destroys both targets and asks each provider
whether every recorded resource is gone. It exits nonzero if one is still
present or its absence cannot be verified. If the Alchemy state is lost
before the ledger lists a target’s resources, inspect that account yourself.
You can repeat it safely. The `remaining` list names
anything left, including the function bundle in the shared AWS assets
bucket and usage without an observed bill. When the bills arrive, repeat
cleanup with `--observed-usd=AWS=<amount>` and
`--observed-usd=Cloudflare=<amount>` to record them.

The state directory contains these files. Keep it until cleanup passes and
the costs are recorded.

| File | Contents | Share it? |
| --- | --- | --- |
| `checkout-teardown.json` | Accounts, endpoints, revision, expiry, reservation, resource IDs and recovery state | No |
| `checkout-failure.log` | Provider errors | No |
| `checkout-apply-evidence.json` | Probe results with opaque endpoint and resource IDs | Yes |
| `checkout-cleanup-evidence.json` | Cleanup outcome, observed costs and remaining items | Yes |

Evidence says `live` only for the Station’s own Yards over its own HTTP
transport. The [fake-transport tests](test/checkout-live.test.ts) produce
`emulated` evidence. They cover a failure after the first host, a crash
before the ledger write and repeated cleanup.

### Track issues on a real backend

This small app creates, renames, completes and reopens issues, keeps one file
with each and shows changes in every open tab. It runs on
[Supabase’s local stack](https://supabase.com/docs/guides/local-development):
the real Postgres, Auth, Storage and Realtime services, in Docker on your
computer. That is not the hosted Supabase service, and HoBo has no provider that
sets up a hosted project.

You need Docker, Node.js 24, pnpm and an installed workspace. Build the
packages it uses, then start it:

```sh
pnpm exec turbo run build --filter=@hobo/example-try-site^...
pnpm -C examples/try-site issue-tracker start
```

Open the address it prints. Use a made-up email address and a password of at
least 12 characters. To see that accounts are separate, create a second one in a
private window. The first start downloads the Supabase command-line tool and its
containers. The page and the services listen on 127.0.0.1 only.

Press Ctrl+C to stop. Your accounts, issues and files are kept for the next
start. To delete them all, run:

```sh
pnpm -C examples/try-site issue-tracker reset
```

The [listing](listings/issue-tracker.json) says what each backend does for SQL,
sign-in, files and realtime, with dated sources.

| Backend | Can it run this app? |
| --- | --- |
| Supabase | Yes, on your computer |
| [Neon](../../packages/internal/providers/data/neon/README.md) | Not yet. The SQL is planned, and HoBo doesn’t set up Neon’s sign-in, files or realtime. |
| [Convex](../../packages/internal/providers/data/convex/README.md) | Not yet. Convex has no SQL, so the data code has to be rewritten. |

To pick one, add `--backend=neon` to `start`. The app has no reduced mode, so if any of the
four features is missing, the command starts nothing and prints each missing
feature with its next step.

#### Check it from start to finish

```sh
pnpm -C examples/try-site issue-tracker check
```

This takes about two minutes and uses its own containers, so it never touches your
issues. In a real browser with separate accounts, it covers a clean start, refused
actions, a stopped backend, a restart that keeps the data and a second run after
a reset. It then deletes everything it made and prints the revision, date,
software versions and steps as JSON. If Playwright has no browser, run
`pnpm exec playwright install chromium`, or set `PLAYWRIGHT_CHROMIUM_PATH` to
one you have.

CI doesn’t run this command because it needs Docker. CI runs the
[access rules](test/issue-tracker-access.test.ts) in an embedded Postgres, with
stand-ins for Supabase’s accounts and file tables.

#### Try the steps without Docker

After `pnpm exec turbo run build --filter=@hobo/data-node-sqlite`, run
`node examples/try-site/issue-tracker.ts` from the repository root with Node.js
24. It creates, completes and reopens an issue in a temporary SQLite database,
then deletes it. It has no sign-in service: its owner names are only labels.

## Compare developer recipes

Three small apps show how routing, a SQL database and a shared leaderboard
behave. They run on your computer and need no provider account. Install the
workspace, then build what they use, from the repository root:

```sh
pnpm exec turbo run build --filter=@hobo/example-try-site^...
```

| App | Without Docker | With a real store in Docker | Execution mode |
| --- | --- | --- | --- |
| Checkout | `routing:demo --local` | Not needed | Local fixture with sample prices |
| SQL API | `sql-api demo` | `sql-api start` | Local fixture, or a local database |
| Leaderboard | `leaderboard demo` | `leaderboard start` | Local fixture, or a local store |

Put `pnpm -C examples/try-site` before each command. The listings for the
[checkout](listings/checkout.json), [SQL API](listings/sql-api.json) and
[leaderboard](listings/leaderboard.json) hold the expected answers, costs and
limits. A test compares those answers with what the fixtures return.

### Checkout behind one URL

```sh
pnpm -C examples/try-site routing:demo --local
```

| Request | Answer |
| --- | --- |
| $5 cap, with a credit | 200 from the first host |
| $5 cap, credit used up | 200 from the cheaper host |
| $2 cap | 503 `budget-exhausted`, sent to no host |

**If you see `budget-exhausted`,** the cap is below every price. Raise it to at
least $3. To see that work, add `--cap=3` and the last request returns 200.

There is nothing to delete: the gateway stops with the command. The checkout
keeps no data, so changing hosts moves nothing.

<details>
<summary>Hosts and prices</summary>

The first host is AWS, with an $8 monthly estimate and an $8 credit. The second
is Cloudflare at $3. These are sample prices. To run the same checkout on local
emulators of both, see [Route checkout by budget](#route-checkout-by-budget).

</details>

### SQL API

`demo` creates one record and reads it back in memory. `start` does the same
against a real database in Docker:

```sh
pnpm -C examples/try-site sql-api demo
pnpm -C examples/try-site sql-api start
```

The API and the database have no password and only accept connections from your
computer, so use sample data. While it runs, use a second terminal:

```sh
curl -H 'content-type: application/json' -d '{"title":"Repair the drawer"}' http://127.0.0.1:4328/records
curl http://127.0.0.1:4328/records/1
```

Press Ctrl+C to stop. Your records are kept for the next start. To delete them
and the container, run `pnpm -C examples/try-site sql-api reset`.

**If you see `store-unavailable`,** the database has stopped. Press Ctrl+C and
start again. Your records are still there.

<details>
<summary>Database and hosted recipe</summary>

`start` runs PostgreSQL 18.4 and `demo` runs PGlite, an embedded PostgreSQL.
`--store=d1` asks for Cloudflare’s SQLite database. It starts nothing and gives
the reason: `PROFILE_INCOMPATIBLE: does not implement data.postgres/v1 >=1`.

The hosted recipe pairs a Cloudflare Worker with a Neon database. HoBo hasn’t
run it on either service. The
[offer fixture](../../packages/internal/manifest/recipes/test/golden/recipe-cloudflare-neon-portable-sql-api-v1.offer.json)
shows what it would create. It prefers Cloudflare Hyperdrive for connections and
can fall back to Neon’s serverless driver. If neither is available, the compiler
returns `BINDING_UNAVAILABLE`; choose a destination with a supported binding.

</details>

### Leaderboard

Two players take turns in first place:

```sh
pnpm -C examples/try-site leaderboard demo
pnpm -C examples/try-site leaderboard start
```

The API and the store have no password and only accept connections from your
computer, so use sample data. While it runs, use a second terminal:

```sh
curl -H 'content-type: application/json' -d '{"player":"ana","score":20}' http://127.0.0.1:4329/scores
curl http://127.0.0.1:4329/leaderboard
```

Press Ctrl+C to stop. Your scores are kept for the next start. To delete them
and the container, run `pnpm -C examples/try-site leaderboard reset`.

**If you see `store-unavailable`,** the store has stopped. Press Ctrl+C and
start again. Your scores are still there.

<details>
<summary>Store and hosted recipe</summary>

`start` runs Valkey 9.1.1, which speaks the Redis protocol. `demo` uses HoBo’s
in-memory reference store. `--store=workers-kv` asks for Cloudflare’s key-value
store. It starts nothing and gives the reason:
`PROFILE_INCOMPATIBLE: does not implement kv.redis-compatible/v1 >=1`.

The hosted recipe pairs a Cloudflare Worker with an Upstash database. HoBo
hasn’t run it on either service. The
[offer fixture](../../packages/internal/manifest/recipes/test/golden/recipe-cloudflare-upstash-live-leaderboard-v1.offer.json)
shows what it would create. The API returns only the ten leaders. To move all
scores, export the sorted set from the store before you switch providers.

</details>

### Check them from start to finish

```sh
pnpm -C examples/try-site sql-api check
pnpm -C examples/try-site leaderboard check
```

Each check takes under a minute and uses its own container, so it never touches
your data. It covers a clean start, refused requests, a stopped store, a restart
that keeps the data and a second run after a reset. It compares the answers with
the offline fixture, deletes everything it made and prints the revision and
steps as JSON. CI doesn’t run it because it needs Docker. CI runs the
[offline fixtures](test/developer-examples.test.ts).

### Ownership, costs and cleanup

On your computer the examples cost nothing, and `reset` deletes what they made.

Each hosted recipe has two parts to claim, and claiming one doesn’t cover the
other. You have 60 minutes for the API and 24 hours for the database or store.
If you claim nothing, the API is deleted. The database or store stays until its
provider deletes it.

<details>
<summary>Provider limits and dates</summary>

- [Cloudflare](https://developers.cloudflare.com/workers/platform/claim-deployments/)
  deletes a temporary account that you don’t claim within 60 minutes (read
  2026-12-26).
- [Neon](https://neon.com/docs/reference/claimable-neon) deletes an unclaimed
  database after 72 hours. It holds up to 100 MB and allows 1 GB of transfer.
  Read on 2026-12-26.
- [Upstash](https://upstash.com/blog/redis-database-for-agents) deletes an
  unclaimed database after about 72 hours, and HoBo knows of no way to delete it
  sooner. Read on 2026-12-26.
- An offer expires 15 minutes after it is issued. HoBo spends nothing on either
  recipe. Get a current quote for each service before you keep it.

</details>
