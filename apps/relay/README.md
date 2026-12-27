# HoBo CI relay

`@hobo/relay` is the hosted HoBo CI relay, a deployable app beside the CLI, CI
and CD apps. It ships two ways from the same pinned commit: as a HoBo app,
through HoBo CD ([`deploy/delivery.ts`](deploy/delivery.ts) and
[`deploy/yard.ts`](deploy/yard.ts), see
[Deploying the relay with HoBo](#deploying-the-relay-with-hobo)), or as an
Alchemy IaC stack ([`alchemy.run.ts`](alchemy.run.ts), see
[Deploying the relay with Alchemy](#deploying-the-relay-with-alchemy)). Both
read their Vercel credentials from the owner's secret store and share the
source upload, build settings and verified promotion in
[`src/ship/`](src/ship/index.ts), exported as `@hobo/relay/ship`. The CLI
loads `@hobo/relay/ship` at run time, so `@hobo/cli` lists `@hobo/relay` as a
production dependency and the `hobo-cli` release image carries it.

For relay recovery when the deployed relay is unavailable, see [BOOTSTRAP.md](BOOTSTRAP.md). Its local sequence qualifies preview and then deploys production from the same commit and `HOBO_HOME` journal. The deploy workflow uses the Vercel CLI pinned in the root frozen lockfile, and production verification requires `GITHUB_SHA`; neither dependency resolution nor commit attestation can silently fall back.

Manual dispatches run the deploy job only from `main`, before any OIDC or deploy step. Record-based preview verification refuses a delivery module unless it updates a declared preview verification node. Root pnpm overrides replace Vercel's vulnerable `path-to-regexp@6.1.0` and `undici@5.28.4` resolutions with `6.3.0` and `5.29.0`, so frozen installs cannot retain those duplicates.

## Run Vercel CI checks locally

`@hobo/relay/turbo-ci` runs the checks declared for the new Vercel CI
runtime on a developer machine or a HoBo-owned runner. The existing HTTP relay
and Sandbox integration are described below.

Vercel CI selects tasks with `"tags": ["ci"]` in `turbo.json`. HoBo asks Turbo
for those resolved task tags, honors `!ci`, package overrides and
`$TURBO_EXTENDS$`, then runs the exact `package#task` entrypoints. Turbo owns the
dependency graph, input hashes, strict environment filtering, outputs and cache.
A dependency tagged `!ci` still runs when a selected check requires it. Package
labels alone do not opt tasks into CI.

The `turbo-ci` tests unset every inherited `TURBO_*` and local-repository
variable through `environmentOverlay()` from `@hobo/core/scoped-overlay`, so a
developer's Turbo settings cannot change their results.
The temporary workspaces use the repository pnpm version and run the fixture
scripts without downloading a package manager or installing dependencies.
This keeps the inputs stable between a build and its cache check.

From this repository's root:

```sh
pnpm ci:local --dry-run
pnpm ci:local
pnpm ci:local --affected --base origin/main
```

The checked-in [package configuration](turbo.json) initially selects only this
package's `test` and `typecheck`. Other packages can opt in with the same task
tags. This does not enable hosted CI or any GitHub Actions workflow.
The local runner requires Turbo >=2.11.10 <3; the root dependency is an
exact pin because the planner consumes its GraphQL task metadata. Vercel's own
documented minimum is Turbo 2.11.7. Recheck the CLI contract before upgrading.

For another checkout, use `pnpm ci:local --cwd /path/to/repository`. Dependencies
and the repository's Turbo version must already be installed. The SDK exposes
`planTurboCi({cwd})` and `runTurboCi({cwd, signal})`; after building the package,
`pnpm --filter @hobo/relay ci:local --cwd /path/to/repository` uses its CLI.
A relative `turboPath` resolves against `cwd` and Node starts it as an absolute
script path, so a name that begins with `-` is never read as a Node option.

`--affected` requires an explicit `--base` and sufficient Git history; `--head`
defaults to `HEAD`. The planner intersects CI entrypoints with Turbo's
input-aware `affectedTasks` query **before** emitting explicit selectors.
Appending `--affected` to qualified selectors does not narrow them in Turbo
2.11.10. Invalid refs fail planning. The default runs every tagged check and
lets Turbo reuse matching cached results. An empty selection succeeds without
starting a task runner. Dry runs query and inspect the graph but execute no checks.

Local cache is the default (`--cache=local:rw`), even for a checkout linked to
Vercel Remote Cache. `--remote-cache` explicitly enables both local and configured
remote cache reads/writes. That can share results with Vercel or another cache
server, subject to input/environment/platform compatibility and provider terms.
It does not change where checks execute. Each invocation uses
`--concurrency=100%` and `--continue=never`, streams task logs, returns Turbo's
exit code, and asks Turbo to stop its task process groups on cancellation. The
CLI continues handling repeated interrupts until shutdown completes. POSIX hosts are
required. Run only trusted checkout code: this is not an isolation boundary.

### Billing and runtime boundaries

As checked October 29, 2026, the [Vercel CI documentation](https://vercel.com/docs/ci)
and [CLI reference](https://vercel.com/docs/cli/ci) document hosted push-triggered
execution, not a self-hosted runner registration or local `vercel ci run`.
HoBo executes the same Turbo checks locally; it does not impersonate a Vercel
worker or publish Vercel CI success checks.

To avoid Vercel CI compute charges, keep hosted Vercel CI disabled in that
repository's Vercel settings. Tagging tasks does not itself enable it. If CI is
already enabled, turn it off there; a local run does not disable it. Configure
branch protection to require the actual HoBo/GitHub check when using the existing
[Actions relay](../../packages/internal/providers/ci/gh-actions/README.md) for automated checks. A local success
does not satisfy a required Vercel CI status.

[Vercel CI pricing](https://vercel.com/docs/ci/pricing) bills bootstrapping as
well as executed tasks. Warming the remote cache can avoid task CPU minutes but
does not guarantee a free hosted invocation. This runner makes no Vercel API
calls and uses no Vercel compute. Commands inside checks, remote caches, the
separate relay, Sandbox runners and deployments may still incur their own costs.

Vercel CPU/image tags describe cloud resource choices; local checks use the
caller's OS and installed tools. HoBo does not reproduce Vercel's per-task VM
isolation, bootstrap snapshots, project secrets, deployment waits or OIDC header
injection. Persistent tasks, managed OIDC tags (including package defaults) and
virtual `#deployment` dependencies are refused before execution. An explicit
`ci:oidc:none` task override is supported. Supply local test services and ordinary
environment variables through existing Turbo `env`/`passThroughEnv` declarations;
keep cloud-only deployment checks on their intended runtime.

### Local runner gates

`test/turbo-ci.test.ts` exercises real Turbo processes for tag inheritance,
opt-outs, required dependencies, cache restoration, affected roots, failures,
cancellation and cloud-feature refusals. `test/turbo-ci-cli.test.ts` verifies empty
dry-run JSON and repeated interrupts against the real CLI. The CLI consumer PACT in
`contracts/turbo-ci.consumer.test.ts` verifies the metadata contract against the
installed binary without Vercel credentials. TypeScript covers the SDK and CLI.
The runner hands the caller's environment, `TURBO_CACHE_DIR` and remote-cache
settings included, to Turbo, so both runner suites drop inherited `TURBO_*`
variables (`test/isolated-turbo-env.ts`): their fixtures hash identically in every
temp dir, and the shared CI cache would otherwise replay a task instead of running
the script the test observes.
The plan uses generated [Protobuf](data-models/turbo_ci.proto), with independent
[CUE constraints and fixtures](data-models/turbo-ci/plan.cue). Check codegen with
`pnpm codegen:check --filter apps/relay`; run `cue vet -d '#TurboCiPlan'
apps/relay/data-models/turbo-ci/plan.cue <fixture.json>` for each plan
fixture (invalid fixtures must fail). Plan fixtures are separate from queue
fixtures because schema-tools applies every top-level CUE schema to that
directory's entire fixture corpus.

Planning is an ephemeral query, not a new durable relay command. It does not
write relay events or projections. Turbo persists its ordinary local task cache;
the generated plan is printed by `--dry-run` and is not accepted as executable
input. The relay's own commands and events are independent of it.

## The relay as a HoBo app

HoBo deploys its own relay, so the relay is declared in HoBo's own app model.
[`src/bindle.ts`](src/bindle.ts) re-exports the Bindle (`hobo-ci-relay`), declared
in [`@hobo/ci`](../ci/README.md#what-the-relay-bindle-declares), at the path the
CLI's project loader looks for (`src/bindle.ts`), so this directory is a HoBo
project. Since ADR-0179 phase 4b it declares no database:

| Resource | Kind | What it is here |
|---|---|---|
| `relay` | `api` | the HTTP entry, `api/relay.ts`, which every route is rewritten to |
| `hobo-ci` | `queue` | repair ticks and stranded-run sweeps, consumed by `api/queue.ts` |
| `hobo-ci-intake` | `queue` | verified webhook deliveries, consumed by `api/intake.ts` |
| `hobo-ci-lease-steps` | `queue` | delayed per-lease steps, consumed by `api/lease-steps.ts` |
| `hobo-ci-plan-usage` | `queue` | finished jobs' usage on its way to the plan host, consumed by `api/plan-usage.ts` |
| `hobo-ci-repair` | `schedule` | the repair tick, every 15 minutes, onto `hobo-ci` |
| `cache` | `kv` | short-lived job state the relay may lose and rebuild (`get`, `set`, `delete`) |
| `config` | `secret` | the config service: the config document and the relay's secrets, read only (`access`) |

`hobo ci deploy` plans from the relay's Yard and Camps ([below](#the-relays-yard-and-camps)) instead of hardcoding Vercel (phase 6).

The Bindle names no provider (`assertNoBindleProviderSelection` holds, and the
test below also scans the declaration for provider and product names): the
target is chosen where the deploy is run. Facts the Bindle model cannot carry
yet are exported beside it, keyed by its resource names: `RELAY_REPAIR_SCHEDULE`
(the cadence `*/15 * * * *`; `b.schedule()` takes none), `relayCache`
(`redisCompatible.store({ ttl, atomicIncrement, atomicCompareAndSet })` from
`@hobo/data-kv`, a `kv.redis-compatible/v1` capability requirement;
`b.kv()` takes none) and `relayConfigService` (read-only, workload identity, a
config document and secrets, refreshed at most once a minute). `relayConfig`
is the relay's `config()` schema: every setting the deployed code reads, by
name and with no value. Its `env.*` fields are the non-secret configuration a
deploy may set; its `secret.*` fields (`CRON_SECRET`, the session key, tokens,
the GitHub App key and secrets, the Sandbox proxy token key) are named only:
the config service holds them. The cache's coordinates are its binding's
(below), not settings here. Phase 6 binds these resources in a Yard and Camp.

The declaration is not deployed code. No entry file and no other source imports
it, and the package's build (`tsconfig.json`) leaves it out, so what Vercel
compiles and bundles for the relay is unchanged and needs neither
`@hobo/bindles` nor its requirement builders at run time; `tsconfig.check.json`
type-checks it.
The cache and Yard use the return types of their public factories. This keeps
the type checker from naming dependencies through another package’s private
installation paths.

`test/relay-bindle.test.ts` ties the declaration to the relay so it cannot
drift: each queue topic and its consumer file equal `vercel.json`'s queue
triggers, the topics equal `RELAY_QUEUE_TOPICS` (no source sends to a literal
topic), the route destination equals the HTTP entry, the repair name equals
the schedule's, and the declared settings are exactly the `HOBO_CI_*` and
`CRON_SECRET` names the deployed code reads: the sources the entry files reach
through their imports. `test/relay-bundle.test.ts` bundles the entry files the
way a deployment does and fails if the bundle reaches `pg`, `@neon/functions`
or `@hobo/data-postgres`.

### The relay's Yard and Camps

The Bindle says what the relay is; [`deploy/yard.ts`](deploy/yard.ts) says where
it runs and what may be bound to it there
(ADR-0157: the
Yard is the binding authority). It is the one place the provider is named.

- **Yard `hobo-ci-relay`**: provider `vercel`, region `iad1`, properties
  `project: hobo-ci`, `repository: Hobo-Labs/HoBo`,
  `rootDirectory: apps/relay`.
- **Camps**: `production` (what a merge to `main` deploys) and `preview` (the
  default of a deploy run by hand). Each lists the capability profiles its
  environment requires; for each, the first row in canonical order is chosen
  (ADR-0151: hard gates, then lexicographic order).

| Profile | Offering | Attached by | In Camp |
|---|---|---|---|
| `web.project/v1` | `vercel.project/v1` (`rootDirectory`) | the deploy | both |
| `api.http/v1` | `vercel.function/v1` (`api/relay.ts`, 300 s) | the git deployment | both |
| `service.queue-consumer/v1` | `vercel.function/v1` (`api/queue.ts`, topic `hobo-ci`, 300 s) | the git deployment | both |
| `queue.at-least-once/v1`, `queue.delay/v1` | `vercel.queues/v1` (topic `hobo-ci`) | `vercel.json` | both |
| `service.scheduled/v1` | `vercel.schedules/v1` (`hobo-ci-repair`, `*/15 * * * *`) | `vercel.json` | both |
| `kv.redis-compatible/v1` | `upstash.redis/v1` via `vercel.marketplace/v1` (`upstash/upstash-kv`, resource `hobo-ci-cache`) | `hobo ci deploy --provision` | both |
| `data.sqlite/v1` | `turso.database/v1` via `vercel.marketplace/v1` (`tursocloud`) | not chosen | catalog |
| `bucket.object/v1` | `vercel.blob/v1` via `vercel.oidc/v1` (store `hobo-ci-cache`, private) | not chosen | catalog |
| `kv.valkey/v1` | `aiven.valkey/v1`, `valkey.self-hosted/v1` via `config-service.url/v1` (`VALKEY_URL` in the config service) | not chosen | catalog |
| `secret-ref.runtime-projection/v1` | `infisical.secrets/v1` via `infisical.oidc-auth/v1` | the deploy's settings | production |

A row's `properties.settings` are the non-secret settings it projects onto the
deployment, and `properties.inputs` the names the deploy must be given. The
config-service row projects no setting and asks for no input: the store's
coordinates live only in the owner's secret store, and `hobo ci deploy`
bundles them into the production build as
`deploy/secret-store.binding.json` from the owner's store session. No
coordinate is ever a Vercel variable. `hobo ci deploy` stages with the
production Camp's bindings, because preview qualifies the build production
serves. The `preview` Camp itself does not choose the config service: the
relay's Infisical identity trusts production tokens only. The rows the Camps do not choose
are the catalog: to move the cache to Valkey, a Camp requires `kv.valkey/v1`
instead (the relay's config loader must then accept `VALKEY_URL`, which it does
not yet). No row holds a credential: the Marketplace integrations write their
own connection variables, and the config service holds the relay's secrets.

A Yard holds only what its own provider runs, including the caches Vercel
provisions through its Marketplace. The Infisical config service, Aiven Valkey
and a self-hosted Valkey are in Yards of their own in the same file, and
`relayJunction` joins them to the relay's Yard. `hobo ci deploy` puts the rows of
all these Yards in one order (profile, product ID, connectivity ID) and takes the
first row for each required profile. The relay's own Yard has no priority.

Like the Bindle, the Yard is a declaration, not deployed code: nothing in `api/`
or `src/` imports it, and the build leaves `deploy/` out.
`test/relay-yard.test.ts` ties it to `vercel.json` and to the Bindle. The
existing connections the Yard binds (`deploy/connections.ts`) are the
`@hobo/relay/deploy/connections` entry, exported as source like the Yard, so a
Yard that hosts the relay elsewhere imports them by name. Product ids
other than `vercel.project/v1` are this Yard's; no provider package resolves
them yet.

### Deploying the relay with HoBo

HoBo delivers its own relay: `hobo ci deploy` reads the Bindle and the Yard and
hands the relay to HoBo CD (`@hobo/cd-core`, [CLI](../cli/CD.md)). It records the
commit as **Builds** (the `hobo-ci-relay` Bindle, its declaration and a source
pin of the repository, ref and commit, stored by digest in the CD artifact
store), promotes it through the relay's pipeline and the CD gate, and a
conductor reconciler realizes it on Vercel. The Set converges only once Vercel
reports the deployment READY.

HoBo is the only builder of the relay, and the Vercel project is never connected to Git.
The deployment command resolves the pinned CLI from `tools/vercel-cli` in a full
workspace install. `HOBO_VERCEL_CLI` can select an executable explicitly. Outside
the workspace, the command can use `vercel` on `PATH`.

- **Preview stages.** The preview node builds this checkout once, at the
  build's commit and nowhere else, with production's settings (`vercel
  pull`, `vercel build --prod`), and uploads it as a production build that
  serves no domain yet (`vercel deploy --prebuilt --prod --skip-domain`,
  `meta` `hoboBuild` and `hoboSha`). It qualifies by that deployment's
  record: READY, this project's canonical id, target production, the
  build's commit.
- **Production promotes the same build.** The production node finds that
  exact build by its build and points the production domains at it
  (`POST /v10/projects/{project}/promote/{deployment}`): no rebuild, so
  production serves the bytes preview verified. It is READY only once
  production serves it.
- **A failed production verification attempts rollback.** HoBo attempts to
  restore the deployment production served before the promotion (`POST
  /v1/projects/{project}/rollback/{deployment}`) and fails the command with
  `HOBO_CI_DEPLOY_ROLLED_BACK` (or `HOBO_CI_DEPLOY_ROLLBACK_FAILED`, naming
  the deployment to restore by hand). Vercel rollback has no conditional
  current-target input, so an external promotion between the pre-rollback
  check and the rollback cannot be prevented; the result reports the observed
  outcome and requires manual recovery when it is not `rolled-back`. A build
  from before account plans does not start while `HOBO_CI_PLAN_ORIGIN` or
  `HOBO_CI_PLAN_TOKEN` is set: remove both before rolling back to one
  ([Account plans](#account-plans)).

The pipeline is delivery-as-code beside the Yard,
[`deploy/delivery.ts`](deploy/delivery.ts) (`hobo cd pipeline apply --file
apps/relay/deploy/delivery.ts` applies the same records):

| Node | Camp | Takes builds from | Verified by |
|---|---|---|---|
| `preview` | `hobo-ci-relay/preview` | the relay's HoBo CI source (`hoboSelfDeliverySources`), or pushed by `hobo ci deploy` | the staged build's Vercel deployment record (READY, this project, the build's commit), or a protected probe of its own `/healthz` when `HOBO_CI_RELAY_PREVIEW_PROBE_OIDC=true` |
| `production` | `hobo-ci-relay/production` | **only** Builds `preview` qualified | probes of `$HOBO_CI_RELAY_URL/healthz` (which must name the build's commit) and `/readyz` |

Each probe must answer 200 on every attempt across a 60 s window; a probe that
cannot reach the relay is an unhealthy attempt, and no data fails the
verification (a node whose origin is unset probes a reserved `.invalid` host).
PASS is the only qualification. **A failed verification fails the promotion
and the job.** A failed production verification also
rolls production back to the deployment it served before the promotion (no
rebuild).
`hobo ci deploy --target production` is refused, before
anything is sent, when preview has not qualified that commit
(`HOBO_CI_DEPLOY_NOT_QUALIFIED`). `--wait` drives the promotion to its end;
without it the command returns once the deployment exists, unverified. The
result keeps its JSON contract (`code`, `data.outputs`, `data.plan`) and adds
`data.delivery` (pipeline, node, Camp, builds, promotion and its state).

The journal is the shared CD journal: `$HOBO_HOME/cd`, or the store
`HOBO_CD_SQLITE_PATH` / `HOBO_CD_POSTGRES_URL` names, the same one
`hobo cd` and `hobo serve cd` read. `@hobo/cd-core` stores the rollout ledger
under the durable `rollout.*` family and folds the reconcile status envelope
itself, so the relay's promotions are ordinary CD records: `hobo cd logs
--camp hobo-ci-relay/hobo-ci-relay/production --yard
apps/relay/deploy/yard.ts` shows them.

#### Contract changes of `hobo ci deploy`

Delivering through HoBo CD changed the verb for anyone who runs it by hand:

| Before | Now |
|---|---|
| `--wait` waited for READY | `--wait` waits for READY, then verifies and qualifies; production needs its probe origin (`HOBO_CI_RELAY_URL`) and is refused without it (`HOBO_CI_DEPLOY_VERIFY_ORIGIN_UNSET`) |
| `--target production` deployed any ref | every deploy needs `--sha`, and production needs preview's qualification of that commit in the same journal (`HOBO_CI_DEPLOY_NOT_QUALIFIED`) |
| a 15-minute wait | a 20-minute driving budget checked between passes; `HOBO_CI_DEPLOY_NOT_READY` also covers a rollout deadline |
| — | new codes: `HOBO_CI_DEPLOY_INCOMPLETE`, `HOBO_CI_DEPLOY_VERIFICATION_FAILED`, `HOBO_CI_DEPLOY_NOT_QUALIFIED`, `HOBO_CI_DEPLOY_SOURCE_UNPINNED`, `HOBO_CI_DEPLOY_DELIVERY_UNAVAILABLE`, `HOBO_CI_DEPLOY_DELIVERY_INVALID`, `HOBO_CI_DEPLOY_BUILD_REFUSED`, `HOBO_CI_DEPLOY_PROMOTION_REFUSED` |

An in-flight provider operation can outlast the budget. The relay does not
durably fence it across lease expiry, processes or restarts, so inspect the
provider and CD journal to establish its outcome before another deploy.

**The relay deploys only through HoBo with the owner's store session.**
The relay's store coordinates live only in the owner's own secret store (the
`HOBO_CI_SECRET_STORE_BINDING` entry), and so does the Vercel deploy token
(`owner://HOBO_CD_VERCEL_TOKEN`, kept by `hobo cd up`): never in the
repository, an Actions secret or variable, or an environment variable. No
GitHub Actions job can hold that session, so no workflow deploys the relay:
[`.github/workflows/relay-deploy.yml`](../../.github/workflows/relay-deploy.yml)
has no push or manual trigger and keeps only the reusable `app-credentials`
job. Deploy from an owner session (HoBo MCP's `choose_secret_store`, then
`hobo ci deploy`, see [BOOTSTRAP.md](BOOTSTRAP.md)): preview
builds the checkout of `--sha` once and stages it; production promotes that
same build and is verified at the Yard's production domain (`/healthz` names
the commit, `/readyz` answers 200), rolling back when that fails
([above](#deploying-the-relay-with-hobo)). Without a session every real deploy
refuses with `HOBO_CI_SECRET_STORE_SESSION_REQUIRED` before anything is sent;
with a session whose store holds no token, with `HOBO_CI_DEPLOY_AUTH_REQUIRED`
pointing at `hobo cd up`. Vercel's Git integration is never connected.

`HOBO_CI_RELAY_STAGED_PRODUCTION=true` makes `hobo ci deploy --target
production --wait --sha <commit>` realize production without promoting traffic:
conductor convergence waits for the staged deployment to be READY, and the
`AFTER_QUALIFIED` finalizer is the only step that promotes it. Its `/healthz`
and `/readyz` are verified on the deployment and, after promotion, on the
public origin `HOBO_CI_RELAY_PUBLIC_URL` (required, `https`) before the deploy
deadline. The finalization hook runs only in the driving `hobo ci deploy`
process; it is never written into the shared pipeline record that `hobo serve
cd` and non-staged deliveries drive. Its promotion is driver-only, so another
CD driver leaves it pending instead of advancing past that finalizer. Staged promotion needs a distinct previous
production deployment, recorded in the CD handover. When live verification
fails, the command fails
with `HOBO_CI_DEPLOY_LIVE_VERIFICATION_FAILED`; if production still names the
rejected candidate, HoBo re-promotes the previous deployment first and reports
`data.rollback` as `completed`, `failed`, `superseded` (a concurrent promotion
moved production, which it leaves untouched) or `unknown`. Anything but
`completed` needs the manual recovery the message names.
The deploy token is the same `owner://HOBO_CD_VERCEL_TOKEN` read through the
owner session. The relay deploy workflow's secret-store verify step annotates
failures through `scripts/ci/relay-deploy-secret-store-verify-report.mts`,
which redacts credentials in check identity, method, result, and detail via
`relay-deploy-redaction.mts` (percent-decoded search, `HOBO_*` codes kept).
The probes of the staged deployment (and of a preview with
`HOBO_CI_RELAY_PREVIEW_PROBE_OIDC=true`) carry a GitHub OIDC token to the
project's Vercel Trusted Source. Outside a GitHub Actions job no such token can
be minted, so those probes answer 503: a preview fails verification, and staged
production fails closed with `HOBO_CI_DEPLOY_RELAY_NOT_READY` before any
promotion (`HOBO_CI_RELAY_STAGED_PRODUCTION` accepts only `true` or `false` on
production `--wait` runs). Public-origin
probes never carry that token.

A relay left behind its sources is raised, not silent: the
[CI health monitor](../../docs/ci/health-monitor.md) compares the commit the
relay's `/healthz` names with the default branch and raises H11 when a later
commit changed this package or a workspace package it is built from (its
pnpm-lock closure, `scripts/ci/relay-inputs.mts`).

[`.github/workflows/app-credentials.yml`](../../.github/workflows/app-credentials.yml)
deposits GitHub App credentials: it reads the one-time manifest code from the
`HOBO_APP_MANIFEST_CODE` Actions secret and takes the relay origin and owner id
as inputs. Agents never provision that secret
([AGENTS.md](../../AGENTS.md#repository-rules-for-every-agent)); `hobo ci app
create` converts the code and writes the store entries without it. The code is never a dispatch or reusable-
workflow input. The caller passes it as a required secret to only the
`app-credentials` job in `relay-deploy.yml`, which refuses a missing or empty
value, masks it, and runs `hobo ci app deposit` to convert it and write the App's
credentials into the store as `hobo-ci-writer`
([secretless first](CONFIG-SERVICE.md#the-relays-store-today-secretless-first)).

In production the relay reads its store's coordinates from the committed
binding (bundled through `vercel.json` `includeFiles`), and derives its
session key, Sandbox proxy key and `CRON_SECRET` from the App private key
(`src/relay-derived-keys.ts`).

#### Deploying by hand

By hand, for a preview or to read a plan:

```sh
# From the repository root: print the plan; nothing is sent, no token is read.
hobo ci deploy --cwd apps/relay --ref main --sha <commit> --team team_… \
  --set HOBO_CI_PUBLIC_URL=https://… --dry-run

# A real run reads the deploy token through the owner's store session
# (HoBo MCP's choose_secret_store first). Preview is the default: it builds the
# checkout, stages the build, verifies its record and qualifies it.
hobo ci deploy --cwd apps/relay --ref <branch> --sha <commit> \
  --team team_… --wait

# Production promotes the build preview qualified (its qualification is read
# from the same CD journal, so keep HOBO_HOME).
HOBO_CI_RELAY_URL=https://… hobo ci deploy --cwd apps/relay --ref main \
  --sha <commit> --team team_… --target production --wait
```

It needs the owner's store session holding a Vercel access token for the
project's scope (`hobo cd up` keeps it). `--set` takes only the `env.*` fields
of `relayConfig` and the inputs of the bindings the Camp chooses; a `secret.*`
field, a setting the Yard already sets, an undeclared name, a storage
integration's variable or a credential-shaped value is refused before anything
is sent. It never sets `CRON_SECRET` or any other secret, and does not create
the project: `pnpm deploy:alchemy` does.

Matching for the relay uses the Yard's own declared catalog (a planner provider
`yard:hobo-ci-relay` advertising the ports its binding rows cover, realized
only by this deployment), because no provider package resolves
`vercel.queues/v1`, `vercel.schedules/v1` or the Marketplace cache yet.

**Status: exercised against fakes only (a pact-backed Vercel transport, a fake
Vercel CLI, fake probe answers, a temporary CD journal, fake GitHub and
Infisical endpoints). No live deployment of the relay was made from this
repository by this change.**

### Deploying the relay with Alchemy

[`alchemy.run.ts`](alchemy.run.ts) declares the relay as an Alchemy v2 stack
(`hobo-ci-relay`) of two `@hobo/yard-vercel/provider` resources: the Vercel
project (`VercelProject`, never linked to Git) and a source deployment of the
checked-out commit (`VercelServiceDeployment`, whose artifact digest is the full
commit SHA). From this directory, after HoBo has established the owner's store
session (HoBo MCP's `choose_secret_store`, or `hobo ci up`):

```sh
pnpm deploy:alchemy
pnpm deploy:alchemy:production
```

- **Credentials.** The stack reads nothing from the environment or `.env`
  (its secrets list disables `process.env`). It opens the owner's store with
  HoBo's cached owner sign-in, reads HoBo CD's Vercel deploy credential, and
  takes the Vercel team from the relay's secret-store binding, exactly as
  `hobo ci deploy` does. Without that session the deploy stops with
  `HOBO_RELAY_OWNER_STORE_UNOPENED`, `HOBO_RELAY_DEPLOY_CREDENTIAL_MISSING` or
  `HOBO_RELAY_BINDING_MISSING`.
- **Project lookup.** Only a 404 permits creation. Failed requests and mismatched project identities stop the deployment before any create request.
- **Stages.** `production` (or `prod`) deploys to production; every other stage
  deploys a preview.
- **Source and build.** The deployment uploads the commit's pinned workspace
  closure (`readRelaySource`) with the shared `RELAY_BUILD_SETTINGS`, and waits
  for Vercel to report it READY.
- **Production.** The owner's binding is bundled as
  `deploy/secret-store.binding.json`, the deployment is staged without a domain,
  and it is promoted only by `promoteVerifiedRelease`: health and readiness
  probes on the production origin, with rollback on failure. The release
  checkpoint is kept under `HOBO_HOME` (default `~/.hobo`), resolved by the same
  rule as the CLI, so both read the same checkpoints.
- **Destroy.** `alchemy destroy` forgets the stack's state and retains the
  Vercel project and its deployments; nothing is deleted.
- **State.** Alchemy keeps local state in `.alchemy/`, which is not committed.

The Alchemy path does not run HoBo CD's builds, pipeline gates, journal or
preview qualification, and does not set project settings or attach Marketplace
resources: those come from `hobo ci deploy --provision`, and the stack reuses
the project they configured.

### Continuity

Every stateful relay resource declares its policy with the `continuity` trait
(`RELAY_CONTINUITY` in `src/bindle.ts`). CI keeps no database and GitHub is the
source of truth, so all of them are `rebuildable`: nothing is copied, which is
the cheapest tier. The cache is rebuilt by name and its fleet moves cold; the
repair queue is refilled by the 15-minute schedule; a lost webhook delivery is
redelivered by the webhook repair and a lost lease step is found by the
queued-job repair, both scanning GitHub from a checkpointed cursor, so an
interrupted scan resumes where it stopped; the config service's store keeps its
own replicas and `hobo ci up` rebuilds what the relay reads. Usage queued for
the plan host is the exception: GitHub cannot give it back, so only the queue's
own durability protects it ([Account plans](#account-plans)).

## Config service

ADR-0179 (phase 3) moves the relay's configuration and secrets to a config
service: Infisical Cloud, read with the relay's Vercel OIDC token, no secret in
its environment. `src/relay-runtime-config.ts` loads the whole configuration
(the config document and every secret, App credentials included) in one call,
parses it into `RelayRuntimeConfig` with its schema
(`src/relay-runtime-config-schema.ts`), and caches it in memory for a minute;
`envRelayConfigSource` gives the same type from the environment for local runs
and tests. `entry.ts` loads it (phase 4b, [below](#the-stateless-relay)). Owner
setup, the variables the deployment declares and the folder's entries are in
[Config service](CONFIG-SERVICE.md); the client is
[`@hobo/secrets-infisical`](../../packages/internal/providers/secrets/infisical/README.md).

## The stateless relay

ADR-0179 phase 4b. What `api/relay.ts` and the three queue entries run is
`composeStatelessRelay` ([`src/stateless-composition.ts`](src/stateless-composition.ts)):
no database, no Neon broker, no address of either in the source. The
PostgreSQL composition, the relay database fleet and store selection, the
Neon broker and the Drizzle relay schema were deleted in phase 7. Rolling back
means promoting an earlier deployment.

**How it is composed.**

1. **Config and secrets**: `RelayRuntimeConfig` from the config service the
   deployment carries (the store binding bundled into a prebuilt production
   build). Production requires this binding even when the selector is unset.
   Only local and preview runs can use the environment. HoBo reads no store
   coordinates from the environment. Configuration is
   loaded once per instance and refreshed at most once a minute; a failed
   refresh keeps the last good copy and is logged as
   `hobo_ci_config_refresh_failed`. The config document (`HOBO_CI_CONFIG_JSON`)
   and the control tokens follow each refresh; the App key, webhook secret and
   cron secret are the ones the instance started with.
2. **The cache fleet** (`src/cache-backend.ts`, `src/cache-fleet.ts`,
   phase 4c; [The cache fleet](#the-cache-fleet) below): every cache the
   deployment binds is a member, in a fixed configured order — an Upstash REST
   pair (`UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`, then
   `KV_REST_API_URL` + `KV_REST_API_TOKEN`), `VALKEY_URL`, `REDIS_URL` (RESP
   over TCP, `ioredis` loaded only then), the Turso pair
   (`TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN`) and `BLOB_STORE_ID` (Vercel Blob
   by OIDC). `VALKEY_URL` and the Turso and Blob names may also come from the
   config service, for names the deployment's environment does not set. With
   none, the in-memory engine, and only off Vercel: a production or preview
   deployment with no cache refuses to start. `REDIS_URL` is not a
   second member when it equals `VALKEY_URL`. A half-configured pair or a
   malformed URL stops the relay and the error names the variable, never its
   value. A cache client is imported only when its cache is bound. Exactly one
   member is active; every port call goes to it. Start-up logs `hobo_ci_cache_fleet` with the
   member ids, their kinds and the variable *names* (and which came from the
   config service); no value is ever logged.
3. **The store**: `RelayCacheStore` over that cache, keys under
   `hobo-ci:<VERCEL_ENV>:` (`local` off Vercel), the config document as its
   read-only config source, the Sandbox proxy token key from the config service,
   and the step scheduler as its `onLeaseChange` hook. Each new lease and each
   `POST /ci/providers/route` answer is also written, once decided, to a route
   journal in the same cache: 24 hours, at most 1,000 entries per account.
   Losing it loses explanations, never a job. A write that fails or takes over
   a second is logged as `hobo_ci_route_record_failed`, and the decision
   stands. Every member is metered
   in the units it bills (commands, rows read and written, or simple and
   advanced Blob operations, counted at its client); at most once a minute per
   instance, and on every repair tick, the delta is added to a monthly counter
   kept on that member and logged as `hobo_ci_cache_usage` (`used`,
   `projected` for the month and `allowance`, per unit, and `overBudget`).
4. **Rebuild**: `githubRelayDiscovery` (GitHub runners, bridge runs, jobs) and
   the Sandbox host's lookup by name are the discovery ports; a lease step that
   finds no record rebuilds the lease by name, and each repair tick runs
   `rebuildInflight` for accounts whose in-flight holds the cache lost.
5. **The hosted runtime, control plane, MCP and Sandbox host**, as before, on
   the cache store. The control plane is read-only: the routes that wrote
   configuration (`PUT /ci/accounts/self/policy`, `PUT …/account`, `PUT …/providers`,
   `POST …/budget-signals`, `…/observations`, `…/rate-observations`, the inbox
   quarantine and retry, and every `/ci/accounts/self/repositories/…` route)
   answer **410**: the body's `error` says configuration is read-only on this
   relay and is written with `hobo ci` through the config service, and its
   `configService` names the binding's kind. The config service supplies no desired
   per-account policies, so this relay has none. Read routes are unchanged. The read
   API is served with the same account tokens and read scope: `GET
   /ci/accounts/self/routes` answers from the route journal, for the
   repositories the account connects now, and `/runner-order` from the
   repository. `/machines`, `/runs`, `/signals`, `/job-times` and `/usage`
   answer 404 `not-stored-here`, because this relay keeps none of that. MCP's change feed is the store's
   change ring. GitHub onboarding (the OAuth session flow, App installation
   and the owner's invitation) runs on the cache since phase 5
   ([Helpers on the cache](#helpers-on-the-cache)).

**Queue topics** ([`src/relay-queue.ts`](src/relay-queue.ts); records
`HostedQueueDelivery`, `HostedLeaseStep`, `HostedPlanUsage` and `HostedStrandedSweep` in
[`data-models/queue.proto`](data-models/queue.proto), constrained by
[`queue.cue`](data-models/queue.cue)):

| Topic | Consumer | Message | Idempotency key |
|---|---|---|---|
| `hobo-ci-intake` | `api/intake.ts` | a verified delivery (body base64, retained up to 7 days) | the GitHub delivery id |
| `hobo-ci-lease-steps` | `api/lease-steps.ts` | one lease step, delayed until due | `${leaseId}:${step}:${n}` |
| `hobo-ci-plan-usage` | `api/plan-usage.ts` | one finished job's usage, retained 7 days and sent again on day 6 ([Account plans](#account-plans)) | `${admissionKey}:${resend}` |
| `hobo-ci` | `api/queue.ts` | the repair tick (schedule `hobo-ci-repair`, every 15 minutes) | none |
| `hobo-ci` | `api/queue.ts` | a stranded-run sweep, delayed to the start of its four-minute window | `stranded-sweep:${window}` |

- **Intake.** `POST /ci/github/webhooks` checks the signature, records the
  delivery's dedupe markers in the cache (3 commands), sends the delivery to
  `hobo-ci-intake` and only then answers 202. If the send fails the markers are
  undone and GitHub gets a 503. The consumer processes the delivery
  (`runtime.processDelivery`: GitHub REST re-reads, queue, reserve, launch). A
  body that is not JSON is acknowledged and logged as
  `hobo_ci_webhook_quarantined` (GitHub can redeliver it for three days); any
  other failure is thrown, so the queue redelivers it.
- **Lease steps** replace the scan over every in-flight lease. When a lease
  enters a chain (`reserved`/`dispatching`: `dispatch-check`;
  `dispatched`/`claiming`: `claim-timeout`; `running`/`uncertain`:
  `reconcile`), the store's hook sends that chain's next rung. Rung `n` is due at
  the lease's `createdAt` plus 1, 2.5, 5, 10, 20, 30, 45, 60, 90, 120, 180, 240,
  360, 480, 720, 1080, 1440 minutes, so two chains of one lease and step use the
  same keys and the queue keeps one. A step reads its lease; if the lease left
  the chain it stops; otherwise it sends the next rung, then recovers a stale
  intent (2 minutes, 17 for a Sandbox operation) or reconciles the lease with
  its host (a `reserved` lease at its dispatch check admits pending work
  instead). A step whose lease the cache lost rebuilds it by name from the job
  the message carries. Past the last rung, the repair tick covers it.
- **Repair tick** (backstop): the cache fleet's tick (usage, register upkeep,
  the budget decision; [below](#the-cache-fleet)), then `rebuildInflight`,
  then the repair scanners on the cache (GitHub deliveries that failed are
  redelivered; queued jobs whose delivery never came are admitted; phase 5),
  then the runtime's full tick over every in-flight lease. This order matters:
  a sealed move must activate before the rebuild uses the new member, and a job
  the scanners find is admitted by the full tick that follows. A sealed cache move
  schedules a delayed repair message (idempotency key
  `cache-fleet-activate-<epoch>`) for when its seal is over.
- **Stranded-run sweep.** GitHub skips scheduled workflows when it is busy, and a
  scheduled workflow itself waits for a GitHub-hosted runner, so the relay also
  looks for workflow runs whose jobs no runner pool picks up
  ([`src/stranded-sweep.ts`](src/stranded-sweep.ts)). It runs
  [`sweepStrandedRuns`](../../packages/internal/ci/core/README.md#stranded-runs),
  the code the scheduled **Merge queue reaper** workflow runs, for each connected
  repository whose committed `.hobo/ci.json` has a complete `runnerRouting`
  policy. Each production repair tick queues a sweep for the current four-minute
  window and the next eight, about 32 minutes, so sweeps go on when the next tick
  is late, and the idempotency key keeps one message per window. A job counts as
  stranded after five minutes, so its run is cancelled within about nine minutes
  and re-run once the cancel settles. Sweeps
  share four minutes between the connected repositories, starting with a
  different one each window; what one could not finish, the next takes up from the
  last 30 minutes of cancelled runs, and once an hour from the last 24 hours. A failed sweep is acknowledged and dropped.
  Each swept repository logs `hobo_ci_stranded_sweep` with counts by outcome. The
  App's installation needs `actions: write`, `contents: read` and `checks: read`;
  the last tells runs the relay cancelled from runs a person cancelled. The App
  manifest requests all three. An App created before it requested `checks: read`
  keeps its old permissions until its owner adds Checks read in the App's settings
  and
  [approves it on the installation](https://docs.github.com/en/apps/maintaining-github-apps/modifying-a-github-app-registration).
  Between those two steps HoBo's owner App check reports that the installation
  still needs approval.
  Without all three the relay cancels nothing, logs `hobo_ci_stranded_sweep_not_permitted` and leaves the
  repository to the workflow. The workflow takes up only runs `github-actions[bot]`
  cancelled, so if the relay stops for a day between a cancel and its re-run, that
  run needs a manual re-run. The sweep runs only in production.
- **The handoff.** In production each consumer hands its message to the current
  production deployment's `POST /ci/internal/queue-wakeup` (authenticated with
  `CRON_SECRET`, from the config service), as since PR #1881: a repair tick that
  fails there is acknowledged and dropped, a delivery, lease step or plan usage
  is answered 503 and held for redelivery. Off production the message
  runs in the consumer itself.

### Account plans

With `HOBO_CI_PLAN_ORIGIN` and `HOBO_CI_PLAN_TOKEN` the relay asks the hosted
HoBo at that origin about each account's plan
([`src/tenant-plan.ts`](src/tenant-plan.ts), over the client in
`@hobo/ci-core/plan-endpoint`). It opens no database: the host holds the plans,
the reservations and the usage. With neither entry the relay asks nobody and
admits jobs as before. With only one it does not start, and `/readyz` names the
other under `missing`. A running instance reads the entries again within a
minute and composes the relay anew when either changed. The old relay serves
until the new one is ready and closes after its last request. If the new one
cannot start, the relay reports `hobo_ci_relay_replace_failed`, keeps serving the
old one, with the old settings, and tries again after a minute.

- **Before a job** the relay asks the host to reserve the job's largest
  possible usage. It waits at most 5 seconds. If the host refuses, or does not
  answer, the job stays queued (`hobo_ci_relay_plan_denied`,
  `hobo_ci_relay_plan_unavailable`). After no answer an instance leaves that
  account alone for 30 seconds, also when it composes the relay for each
  request. Other accounts' jobs still start.
- **When a job ends** its lease settles at once and its measured usage goes on
  `hobo-ci-plan-usage`, outside the cache. If the queue refuses the message, the
  lease keeps its place in the account's index and a later pass sends it again
  (`hobo_ci_relay_metering_failed`).
- **Delivery.** `api/plan-usage.ts` hands the message to the relay, which sends
  the usage to the host under the job's admission key. The host counts one
  admission key once, so a repeated message or a lost reply bills once. If the
  host does not confirm, the relay reports `hobo_ci_plan_usage_undelivered` and
  the queue redelivers after 30 seconds, rising to 5 minutes.
- **Rejected usage.** When the host rejects the request itself (HTTP 400 or
  413), waiting does not repair it: one side needs a fix. The relay reports
  `hobo_ci_plan_usage_rejected`, keeps the usage and sends it again hourly, the
  longest the queue holds a message between deliveries.
- **Long outages.** The queue keeps a message for at most 7 days. When a
  delivery fails on a message at least 6 days old, the consumer sends a new copy
  and only then acknowledges the old one (`hobo_ci_plan_usage_resent`), so usage
  waits as long as the outage lasts. The copy counts one more `resend` in its
  record and its idempotency key, so the queue's 24-hour dedupe window does not
  drop it. The consumer does this itself, so it also covers a production relay
  that cannot start.
- **Turning it on.** Deploy a build that knows the entries and let its
  production verification pass, then add both. Older builds refuse them.
- **Removing the entries** while usage is queued keeps it queued. It is
  delivered once both entries are back. A job that still runs when they are
  removed is not billed, and the host keeps its reservation, which counts
  against the account's plan for the rest of the period: a lease does not record
  that a plan admitted it. So:
  1. Switch off the accounts' offers (`"enabled": false` in
     `HOBO_CI_CONFIG_JSON`).
  2. Wait at least a minute, with `hobo_ci_config_refresh_failed` quiet, so that
     every instance has read the change and admits no more jobs.
  3. Let the running jobs finish. Then wait until
     `hobo_ci_relay_metering_failed` is quiet for one 15-minute repair pass, so
     that every ended job's usage is on the queue.
  4. Remove both entries and switch the offers back on.
- **Rolling back** to a build from before account plans: remove both entries
  first, in the order above. Such a build refuses the unknown entries, so it does
  not start while either is set, and HoBo's own rollback after a failed
  verification does not remove them.

Two cases can still lose usage. An instance that has not yet read newly added
entries (up to a minute, longer while the config service does not answer) retires
a job that ends there without billing it. And a lease's admission key comes from
its id: if a runner ended without serving its job, the plan host is down, and the
cache is lost before that lease's queued usage is billed, the rebuilt lease can
get the same id. Both runs then share one admission key, the host counts it once,
and the second run is not billed.

Vercel delivers a message to the deployment that sent it. Deleting a deployment
that still has usage queued can lose that usage, so delete old deployments only
when `hobo_ci_plan_usage_undelivered` is quiet.

[`test/tenant-plan.test.ts`](test/tenant-plan.test.ts) runs the composed relay
against the real endpoint code from `@hobo/ci-core/plan-endpoint` with an
in-memory plan. An in-memory queue stands in for Vercel's: it applies the
retention, delay and dedupe window above.

**Probes.** `/healthz` answers 200 always, before the relay is composed, with
`{ok: true, commit}`: the commit Vercel built the deployment from
(`VERCEL_GIT_COMMIT_SHA` for a Git deployment, falling back to `HOBO_CI_SOURCE_SHA` for a managed source deployment), or null when neither contains a full commit. Vercel's Git SHA takes precedence whenever both are present.
`/readyz` answers 200 or 503 with `{ready, configService, configStale, cache,
executionHost, workers}`: the config service loads, the cache answers a read
(one command), an execution host (the Sandbox controller) is configured, and
the repair evidence in the cache is not `failing`; a stale config copy is
reported but still ready, and `workers: "starting"` (no evidence yet: a new
deployment, or a lost cache) is ready too. While the relay cannot start (the
config service unreachable on a cold start, an invalid configuration or cache
binding) `/readyz` answers 503 `{ready: false, started: false, state}` and
every other route 503. `state` names why, never a value: `not-configured` (the
store holds no valid relay configuration, or none is bound), `config-service-denied`
(the store refused the relay's OIDC identity), `config-service-unavailable`,
or `start-failed` (the log's `hobo_ci_relay_init_failed` says more). When the
store's folder is read but incomplete, `not-configured` also names the relay's
own entries by name: `missing` (required and absent; the keys derived from the
App private key are not listed while that key is missing) and `invalid` (held
but refused by their parser). Entries the relay does not use are never named.

**What the deployment needs.**

| Name | Where | What |
|---|---|---|
| `deploy/secret-store.binding.json` | bundled into the prebuilt production build from the owner's store session, removed once staged; never committed | the store's coordinates ([Config service](CONFIG-SERVICE.md)) |
| `HOBO_CI_CONFIG_SERVICE` | optional | Production always requires the Infisical binding. Only local and preview runs accept `env`. |
| `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`, or `KV_REST_API_URL` + `KV_REST_API_TOKEN`; `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN`; `BLOB_STORE_ID` | injected by each cache's Marketplace integration or store connection | cache-fleet members (or `VALKEY_URL` / `REDIS_URL` for Aiven or a self-hosted Valkey) |
| `VALKEY_URL`, `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `BLOB_STORE_ID` | the config service, optional | members the environment does not bind (an Aiven Valkey URL is stored here) |
| `VERCEL_USAGE_TOKEN` | the config service, optional | lets budgets use what Vercel billed for Sandboxes ([Provider spend](#provider-spend)) |
| `HOBO_CI_PLAN_ORIGIN` + `HOBO_CI_PLAN_TOKEN` | the config service, optional | the hosted HoBo that answers for account plans; both or neither ([Account plans](#account-plans)) |
| `HOBO_CI_CACHE_OFFERS_JSON` | the config service or project env, optional | the declared offers, budget caps and switch marks ([below](#the-cache-fleet)) |
| `HOBO_CI_CACHE_MONTHLY_COMMANDS` | project env, optional | Upstash's allowance in the default offers |
| `HOBO_CI_EVENTS_URL`, `HOBO_CI_EVENTS_TENANT` | project env, optional | relay failures as CloudEvents; an unset or empty tenant is `hobo-ci`, a blank or padded one stops the relay at start |
| Every `RelayRuntimeConfig` key | the config service | [Config service](CONFIG-SERVICE.md#what-the-folder-holds); `HOBO_CI_SANDBOX_PROXY_TOKEN_KEY` (32 random bytes, base64url) is required with `HOBO_CI_SANDBOX_ENABLED` |

No `DATABASE_URL*` or Neon variable is read.

**Cache commands per job.** `test/stateless-relay.test.ts` pins them for one
Sandbox job through the whole composition (in-memory engine, scripts cached):
3 per webhook delivery (three deliveries), 57 for the intake that queues,
reserves and launches it (a launch is ten lease transitions, each a
compare-and-set plus the routing check a held state takes, four ring appends
and the egress and proxy bindings), 6 and 2 for the in-progress and completed
deliveries, 4 for the first three step rungs, 20 for the step that stops both
VMs and settles, and 1 for the step that ends the chain: **99**, plus one
command for the usage counter in each relay-clock minute the relay did work
(four in the test's hour, so it pinned **103** in phase 4b). Phase 5 pins
**104**: settling reads the proxy VM's own meter into the cache before the VM
is stopped (3 commands), and the warm-up repair tick, which now runs the
scanners, moves one usage-counter flush out of the measured phases. Measured
spend pins **106**: budget checks read each payer's [reading](#provider-spend)
at most once a minute, also when nothing has measured it (2 commands). Recording the routing decision behind
the lease pins **108** (2 commands, and a third once the account's journal is
full). Provider health and label-routed work pin **114**: recording that a
launch was asked for (2 commands), and a launch check that reads both the work
the relay did not place and the Sandbox jobs that just finished (4 commands). The store's own
per-step cost on a workflow-bridge path is in
[`@hobo/ci-gh-actions`](../../packages/internal/providers/ci/gh-actions/README.md#command-cost) (62 before
phase 4b, 43 after).

**Tests.** `test/stateless-relay.test.ts` composes the relay over the in-memory
cache, an `env` config source, an in-memory queue with the platform's
idempotency and delays, a GitHub stand-in and Sandbox drivers that keep VMs in
a map: a job from webhook to settlement; duplicate deliveries (the same id
twice, the intake message delivered twice, GitHub's redelivery under a new id)
giving one lease, one Sandbox and one runner; the cache wiped mid-job and the
lease rebuilt by name, the running job adopted rather than stopped and nothing
provisioned twice; every configuration write refused with 410; and `/readyz`
and `/healthz`; and, since phase 5, a lease rebuilt after a cache loss
settling from its proxy VM's meter (and staying unsettled when neither the
cache nor the VM has one), the delivery and queued-job scanners on the cache,
worker health reported as starting, ok and failing, and the owner's
invitation redeemed once. `test/relay-offers.test.ts` lowers every manifest in
`offers/` and checks the defaults against the catalog. `test/cache-backend.test.ts`, `test/cache-fleet.test.ts` and
`test/relay-queue.test.ts` cover the cache bindings and offers, the cache
fleet (one member; several, bootstrapped and cached; failing closed; a
planned move sealed, refused everywhere once cached answers lapse, then
activated; no move back within the month; a failover after probing; usage
per member), the messages, the step ladder and the handoff. The handoff's bodies and answers are a PACT
([`contracts/queue-handoff.pact.json`](contracts/queue-handoff.pact.json)),
executed by `contracts/queue-handoff.consumer.test.ts` against both sides.
Nothing here has run against Vercel, Upstash, Infisical or GitHub.

`test/scheduled-relay-emulator.test.ts` registers an explicit 15-minute local
interval with the schedule emulator. It sends each synthetic tick through the
relay's authenticated repair endpoint and queue worker, then checks duplicate
delivery, cache-loss recovery and settlement. It does not emulate Vercel cron
timing or prove provider delivery guarantees.

### The cache fleet

`createCacheFleet` ([`src/cache-fleet.ts`](src/cache-fleet.ts)) puts every
bound cache behind one `EphemeralStatePort`.

- **A local-mode fleet.** The caches are the members of a `ONE_ACTIVE` fleet
  built in the process with `createLocalFleet` ([`@hobo/fleet-core`](../../packages/internal/fleet/core/README.md)
  `/membership`): one `BACKEND` member per bound cache, in configured order,
  each declared under the owner's `AUTO_OWNER` approval and so `ACTIVE` at
  once, with unique names (the cache ids). Its policy carries
  `failover_after_ms` from the marks and `membership_epochs` from
  `membershipEpochs` in `HOBO_CI_CACHE_OFFERS_JSON`, false unless set (it is
  turned on at the last cutover step). No authority, bus or network is
  involved; `test/cache-fleet-isolation.test.ts` fails any network call.
- **One active member, from the register.** `createOneActiveFleet`
  (`@hobo/fleet-core/assignment`) runs the loop and answers which member is
  active. The fleet's assignment log is kept on every member in
  `hobo-ci:<env>:fleet:assignment` (`ephemeralAssignmentReplica`) and the
  active member is the majority-decided current entry. An instance
  caches the answer for a minute, counted from when its read started. With a
  single member there is no register and nothing is read. An empty register
  is bootstrapped with the first configured member, the same bytes from every
  instance.
- **Failing closed.** With no majority, an epoch completion cannot settle, or
  a sealed fleet, every cache call fails with `CacheFleetUnavailableError`
  (`retryable`): a queue message is redelivered, a webhook is answered 503
  (as when the cache is down), `/readyz` reports `cache: false`. The relay
  never guesses a backend. With two members, losing either leaves no
  majority: a failover needs three or more.
- **A move seals first.** A tick that decides to move writes a sealed entry
  (nobody may write), sends the delayed activation tick, and returns. After
  2.5 minutes (`DEFAULT_SEAL_WAIT_MS`, more than twice the minute an instance
  caches its answer, so every cached answer has lapsed and every call made
  under it has ended) a tick writes the target as active. No two instances
  write to different members. A planned switch seals with the old member
  still named (it takes the entry first); a failover seals with none. A target
  that goes away while sealed is replaced by the failover choice. The new
  member starts cold and the relay rebuilds leases by name, as after any
  cache loss.
- **Budget routing on the repair tick.** Usage is flushed; the register is
  completed, repaired, rejoined and its TTL refreshed on every member; each
  member's spend this month is read from its own counters
  (`hobo-ci:<env>:fleet:usage:<member>:<unit>:<YYYY-MM>`); the month's
  workload is converted into every member's units with the bindings' cost
  tables (`EPHEMERAL_STATE_COMMAND_COST`, `LIBSQL_EPHEMERAL_COST`,
  `VERCEL_BLOB_EPHEMERAL_COST`) by the mix of port calls this instance
  routed (one unit for one unit until it has routed any); and `routeFleetByBudget` decides: free, then prepaid, then the
  cheapest pay-as-you-go (`routeFleetByBudget` of
  [`@hobo/economics-backend-routing`](../../packages/internal/economics/backend-routing/README.md) is the loop's
  `chooseAction`); leave the active member at **90%** projected of an
  allowance it would stop at, take another only below **80%**, so a member
  left for its allowance is not taken back until the next month; a move for
  preference alone only to a cheaper tier or month, after an hour on the
  current one; a failover when the active member has failed for 10 seconds
  (the tick probes it three times, five seconds apart). The tick returns a
  `OneActiveTick` (`single`, `bootstrap`, `activate`, `sealed-waiting`,
  `reseal`, `keep`, `hold`, `switch`, `failover`, `no-majority`,
  `undecided`, or `membership` once membership epochs are on). The loop logs
  `hobo_fleet_assignment_tick`, and each decision is one
  `hobo_ci_cache_fleet_decision` line: action, epoch, active, target,
  reasons, eligible members and each member's projected percentage and cost.
- **Offers.** Defaults ([`src/cache-offers.ts`](src/cache-offers.ts)) are the
  vendor free tiers recorded in the ADR on 2026-11-11: Upstash 500,000
  commands a month then blocked; Valkey (Aiven free or self-hosted) no
  command cap; Turso 500 million rows read and 10 million written then
  blocked; Blob pay-as-you-go at $0.40 a million simple and $5 a million
  advanced operations in the published `iad1` rates, with store billing
  unverified and no default price cap; `REDIS_URL` has no model, so it is
  only ever a failover target. `HOBO_CI_CACHE_OFFERS_JSON` (`RelayCacheOffers`,
  [`data-models/cache_offers.proto`](data-models/cache_offers.proto),
  constrained by `data-models/cache-offers/cache_offers.cue`) replaces an
  offer per member and sets the caps and marks; an invalid document fails
  start-up naming the key.

Vercel rates checked December 8, 2026 for the offers' declared region, `iad1`:

- Blob charges $0.023 per GB of storage and $0.05 per GB of Blob data transfer
  alongside the operation rates. Cache-miss reads and metadata calls are
  simple operations. Uploads and lists are advanced operations. Deletes are
  free. The cache router only estimates operations. Storage, transfer, and
  separately billed CDN resources are outside that estimate.
- Queues charges $0.60 per million API operation units. Sends, receives,
  deletes, visibility changes, and push notifications count. Message sizes
  round up in 4 KiB chunks. The relay supplies idempotency keys on its queued
  sends, which Vercel bills at twice the units for those sends. Push deliveries
  with max concurrency also use twice the units. Function compute is billed
  separately. The reference rate card is available in the catalog. The
  lifecycle offer still treats deployment usage as unverified.
- Hobby includes 10,000 simple Blob operations, 2,000 advanced operations,
  1 GB of Blob storage, 10 GB of Blob transfer, and one million Queue API
  operations. Pro's $20 monthly credit is shared across managed infrastructure.
  The relay offers do not allocate that credit to either product.

[Vercel iad1 prices](https://vercel.com/docs/pricing/regional-pricing/iad1) ·
[Blob usage](https://vercel.com/docs/vercel-blob/usage-and-pricing) ·
[Queues usage](https://vercel.com/docs/queues/pricing) ·
[Pro monthly credit](https://vercel.com/docs/plans/pro-plan#monthly-credit)

What it costs: with two or more members, each busy instance reads the
register once a minute on every member (about 43,000 reads a month per
instance per member), and each repair tick about four commands per member.

A usage write that fails is kept and added to the next one, so a member's counter
can lag but no measured usage is dropped while the instance lives.

A lookup of a Sandbox name that does not exist was observed to answer 404
`not_found`, which the rebuild takes as "no such Sandbox". Each cache member is
metered at its own client.

### Provider spend

Budget exposure is the spend plus in-flight holds. `CacheProviderSpend`
(`src/provider-spend.ts`) measures that spend for two kinds of offer, and the
store corrects the configured figure with it
([rules](../../packages/internal/providers/ci/gh-actions/README.md#keys-values-and-ttls)).

| Offer | Read with | Measured when |
|---|---|---|
| Vercel Sandbox | Vercel's billing charges, with `VERCEL_USAGE_TOKEN` | the config service holds the token; `providerAccountId` is the team that pays |
| `github` on `gh-actions` | GitHub's billing usage, with the relay App's installation token | `providerAccountId` is the login of an owner whose repository the account connects, and the owner has granted the App the organization permission Administration: read, which its manifest does not ask for. GitHub answers no App for a personal account |

- **When.** The repair tick reads each payer at most once an hour, before it
  admits waiting jobs, and asks again on the next tick when a read fails. A slow
  provider holds the tick for five seconds at most; its reading then serves the
  next check.
- **Cached.** The reading is a `RelayProviderSpend` record
  ([`data-models/provider_spend.proto`](data-models/provider_spend.proto)) and
  serves its UTC month only. An instance rereads it at most once a minute. With
  no measurable offer the relay spends no cache command on it.
- **Unmeasured.** Without a token, permission or reading, exposure stays the
  configured spend plus holds. The tick logs
  `hobo_ci_provider_spend_measured` or `hobo_ci_provider_spend_unmeasured` with
  the provider's name, or `all` when it could not read the configuration.
  Budget checks keep using the month's last reading meanwhile.
- **What GitHub costs.** The month's billed amount for Actions compute, after
  included and public-repository minutes. GitHub does not say how late usage appears, so the reading claims to
  cover only up to the start of the month.
- **Budgets follow the calendar month** for a measured offer: the figure starts
  again on the first, in UTC.

`test/provider-spend.test.ts` covers this with stand-ins, up to a job the
composed relay refuses because Vercel reports its budget spent. Neither
provider has been read live.

### Helpers on the cache

ADR-0179 phase 5. What the removed PostgreSQL composition kept in its own
tables lives in the cache fleet's active member, each record with a TTL; the key
table is in [`@hobo/ci-gh-actions`](../../packages/internal/providers/ci/gh-actions/README.md#keys-values-and-ttls).

- **Repair scanners.** `createWebhookRepair` and `createQueuedJobRepair`, as
  before, over `CacheWebhookRepairClaims` and `CacheQueuedJobRepairClaims`:
  one lock per scanner and App, cursors in the cache, the 20-a-minute
  redelivery window and the 10-a-minute REST budget as minute counters. A
  delivery the relay already took in (its 24-hour delivery marker) is not
  redelivered. Each repair tick runs both once and the queued scan up to nine
  more steps (its REST budget's worth), then resumes from its cursors on the
  next tick: no continuation messages. A queued job the scan finds is
  admitted under its deterministic lease id, so one already admitted, or
  rebuilt by name after a cache loss, is a no-op.
- **Worker health** (`src/worker-health-cache.ts`, record
  `RelayWorkerHealth` in [`data-models/worker_health.proto`](data-models/worker_health.proto)):
  the last success and failure of the repair tick and each scanner, per
  deployment, 24 hours. Missing is `starting`; a failure newer than the last
  success, or no success for 45 minutes, is `failing`, and `/readyz` answers
  503.
- **No fleet verdicts.** The relay keeps no verdict, reporter state or
  allowance: a runner's health is its own `Observation` as a member of fleet
  `hobo`, read through `@hobo/fleet-core/client`.
- **Sessions, OAuth `state`, App installation**: `createStatelessAppOnboarding`
  from `@hobo/ci-gh-actions`. Records are named by an HMAC under a key derived
  from `HOBO_CI_SESSION_KEY` and, where they hold a credential, sealed with
  AES-256-GCM under another; the browser carries only an opaque cookie. A
  verified installation is usable for a day and logged as
  `hobo_ci_installation_verified` (ids only) for `hobo ci` to write into the
  config service. Registering an App answers 410.
- **Owner bootstrap.** `POST /ci/app-bootstrap/start` with
  `Authorization: Bearer <invitation>` redeems the invitation the config
  service holds (`HOBO_CI_BOOTSTRAP_TOKEN_SHA256`, expiring at
  `HOBO_CI_INVITATION_EXPIRES_AT`) once (a consumed marker in the cache until
  it expires) and sets a ten-minute `__Host-hobo_ci_bootstrap` cookie that
  stands for `HOBO_CI_ONBOARDING_CONTROL_TOKEN` on the same-origin owner
  routes and the OAuth start. The owner-control rewrite (`src/owner-control.ts`) keeps the
  request's other headers when it adds that bearer, `X-Forwarded-Proto`
  included, because the same relay handles the rewritten request and its
  `trustProxy` check reads it. Every other `/ci/app-bootstrap/` route answers
  410: `hobo ci` creates the App. `hobo ci` rotates the invitation after use.
- **Sandbox meters.** The proxy VM counts what it reserved and the quota calls
  it made, and answers `GET /internal/meter` to the lease's derived token.
  The Sandbox host reads it before stopping the VM and keeps it in the cache
  (`sbx:proxy-meter:<leaseId>`); settlement charges the larger of it and the
  relay's own counters, and uses it alone after a cache loss, so a rebuilt
  Sandbox lease settles (its runner, GitHub's `runner_id`, is deleted first).
  Only GitHub's documented `204` confirms that deletion and writes
  `ci.RunnerDeleted`. Any other answer, a `404` included (GitHub also answers
  it for a missing permission or another installation), is an unconfirmed
  revocation (`revocation-unconfirmed`) and the lease stays `uncertain`.
  A VM that no longer answers leaves the relay's counters; with neither, the
  lease stays `uncertain` until its record lapses.

### Offers as provider manifests

Each cache-fleet backend and lifecycle driver is a provider manifest in
[`offers/`](offers/) (`hobo.provider-manifest/v1`, ADR-0178): Upstash Redis
(free and pay-as-you-go), Aiven for Valkey free, Turso free, self-hosted
Valkey, Vercel Blob (prices **unverified**), Vercel Queues (price
**unverified**: an external charge model, so the catalog reports it unrated,
never free) and Vercel Workflows on the managed World. Cache offers declare
`kv.ephemeral-state/v1` (`KV_EPHEMERAL_STATE_PROFILE` in
`@hobo/data-kv`), drivers `lifecycle.lease-driver/v1`
(`LIFECYCLE_LEASE_DRIVER_PROFILE`, `src/lifecycle-driver.ts`).
`scripts/generate-offers.mts` lowers them with `@hobo/manifest-provider` into
`@hobo/economics-pricing` catalogs and writes `src/_generated-assets/relay-offers.ts`
(`pnpm test` fails when it is stale): the catalogs, each cache backend's
default offer derived from its rate card, and the drivers' offers. What a
catalog cannot say is in the generator's binding table, with its reason: that
a free plan is blocked, not billed, when spent, and when a driver may be
chosen. `defaultCacheOffers` reads those defaults;
`HOBO_CI_CACHE_OFFERS_JSON` still overrides them, and
`HOBO_CI_CACHE_MONTHLY_COMMANDS` Upstash's allowance. At start-up one
`hobo_ci_offer_selection` line logs the policy decision: the driver chosen
(Vercel Queues), why each other driver was not (Workflows: not built, and not
pinnable before 2026-11-18), and each cache backend's rate card. The
catalogs are registered by the phase 6 deploy (`hobo registry add`), not by
the relay.

Aiven's free Valkey plan, as Aiven stated it on 2026-11-11, is a single node with
1 GB of RAM, about 512 MB of it usable. It has no command cap, powers off when
idle and does not let you choose the region. The manifest does not model Aiven's
paid plans. The connection URL carries the password, so it is stored only as
`VALKEY_URL` in the config service.

## Hosted relay

The relay's HTTP surface is not this package's: `createRelayHandler` (Fetch),
`createNodeRelayHandler` (Node adapter) and the failure log live in
[`@hobo/ci-gh-actions`](../../packages/internal/providers/ci/gh-actions/README.md#one-http-layer) and are the
same code `hobo ci serve` and the container image run. This package is the
Vercel host around it: the function entrypoint, which paths stream
(`src/relay-streams.ts`), the queue consumers, the schedule, the cache store
wiring and the Sandbox runner.

It runs the same relay core as the Node service ([one relay, thin
hosts](../../packages/internal/providers/ci/gh-actions/README.md#one-relay-thin-hosts)); what is specific to
this host is the relay cache store, the queue topics and 15-minute schedule
that drive intake, lease steps and repair, the Sandbox runner backend, OAuth
onboarding, and the webhook and queued-job repair.

The relay's [MCP server](../../packages/internal/providers/ci/gh-actions/README.md#mcp-server) is mounted at
`/mcp` with `sessions: "none"`: a function instance does not outlive its
request, so each request stands alone and is answered with JSON, `/mcp` is not
a streaming path, and resource subscriptions are not advertised. Tools and
resources work as on the Node service, and `wait_for_events` is the change
feed. A wait holds the function for its duration, so its ceiling comes from
the function's own limit: `vercel.json` gives `api/relay.ts` a `maxDuration`
of 300 seconds (the limit the queue consumer's two-minute wait for a worker
pass already assumes), `src/function-limits.ts` holds the same number, and
`mcpWaitCeilingMs` keeps 30 seconds of it back and never exceeds 50, the most
an MCP client waits by default. `test/function-limits.test.ts` fails if the
two numbers differ. The server reads through the store's `observer()`, and
`wait_for_events` reads the store's change ring.

### Owner sign-in

`/owner-login/*` lets a restarted HoBo process reconnect to this relay with
one GitHub confirmation instead of the owner setup form
(`createRelayOwnerLogin` in `@hobo/ci-gh-actions`, mounted by
`src/stateless-composition.ts`). `POST /owner-login/device` starts GitHub's
device flow with the App's client id and returns GitHub's user code with a
device code the relay sealed (AES-256-GCM, key derived by HKDF from
`HOBO_CI_SESSION_KEY`), so only the relay can redeem it. `POST
/owner-login/token` redeems it at GitHub, checks the GitHub account against
the installations of `HOBO_CI_BOOTSTRAP_ACCOUNT_ID`'s control credentials
(`relayOwnerAccount`: the installation's user, or an active administrator of its
organization, through the App's `members: read`), revokes the user token with the
App's client secret and returns an eight-hour sealed session that names the
GitHub user. `POST /owner-login/credentials` takes that session as a bearer,
rechecks with the App's installation token that the user still owns one of the
account's installations (a demoted or removed owner gets `not_owner`), and resolves
`github-app://<owner>/<repo>` to an installation token for a repository the
account binds, or `owner://HOBO_CI_ACCOUNT_TOKEN` to a 15-minute sealed
account credential that the account API (and the relay's MCP server) accept
with the account's scopes. Any other entry is `not_resolvable`: the relay never
returns its App private key or a stored entry. Every value is sealed and checked
statelessly, and a configuration that drops the account ends its sessions.

Sessions, account credentials and MCP OAuth tokens carry the time their sign-in
started and a session family, and are refused when that time is before the
account's `sessionsIssuedBeforeMs` (the highest on its control credentials) or
when the family is revoked. The relay keeps spent MCP codes, spent refresh
tokens and revoked families in the cache (`CacheRelaySessionFamilies`).
`POST /owner-login/sign-out-everywhere` takes an owner session as a bearer and
a one-use `hobo-secret-writer` client id and secret in the body
(`src/owner-sign-out.ts`): under the account's `owner-sign-out` cache lock it
reads `HOBO_CI_CONTROL_TOKENS_JSON` fresh from the config service, sets the
account's epoch to the later of its current value and now plus one
millisecond, writes it back with the writer credential (never kept), drops the
cached configuration and returns the epoch. The lock keeps two sign-outs from
lowering it; a held lock, an unreadable store or a failed write is
`store_unavailable`, a refused writer `writer_refused`, and an entry without
HoBo's `managed-by=hobo` metadata `ownership_unproven` (left unchanged). Only an Infisical
config service offers it; elsewhere it is `not_configured`. Refusals follow RFC 8628
(`authorization_pending`, `slow_down`, `access_denied`, `expired_token`) plus
`not_owner`, `not_configured`, `device_flow_unavailable`, `session_required`,
`not_bound`, `not_resolvable`, `invalid_request`, `github_refused`,
`writer_refused`, `ownership_unproven` and `store_unavailable`. The
messages are `relay_owner_login.proto` with `relay_owner_login.cue` in
`@hobo/ci-gh-actions`; `contracts/relay-owner-login.provider.test.ts` verifies
HoBo's consumer pact (`apps/cli/contracts/relay-owner-login.pact.json`)
against the composed relay, and `test/stateless-owner-login.test.ts` checks that
the account credential reaches the account API and expires. A live GitHub
confirmation is a release check.

### MCP OAuth

An MCP client (Claude Code, Cursor, Codex, VS Code) configured with only
`https://<relay-origin>/mcp` signs the owner in through GitHub once and stays
signed in: the relay is its own OAuth authorization server
([`createRelayMcpOauth`](../../packages/internal/providers/ci/gh-actions/README.md#oauth-sign-in), mounted by
`src/stateless-composition.ts`). A request to `/mcp` without a credential is
answered 401 with `WWW-Authenticate: Bearer
resource_metadata="<origin>/.well-known/oauth-protected-resource"`; the client
reads that document and `/.well-known/oauth-authorization-server`, registers
itself at `/oauth/register`, and opens `/oauth/authorize` in the browser. The
owner confirms the client on the relay's consent page and signs in with
GitHub's web flow (the App's client id and secret, `redirect_uri`
`<origin>/oauth/callback`); the callback resolves the GitHub user to
`HOBO_CI_BOOTSTRAP_ACCOUNT_ID` exactly as owner sign-in does and sends the
client a 60-second code. `/oauth/token` exchanges it (PKCE `S256`) for a
one-hour access token in the owner sign-in's account-credential format, which
the account authenticator already accepts, and a 30-day refresh token; each
refresh rotates it, extends the session and rechecks with the App's
installation token that the GitHub user still owns an installation of the
account, so revoked ownership ends the session.

Nothing is stored: the registered client, the authorization request, the
GitHub `state`, the code and the refresh token are sealed (AES-256-GCM, a key
derived by HKDF under `hobo-ci-mcp-oauth/v1` from `HOBO_CI_SESSION_KEY`) and
carry their own expiry, so rotating the session key signs every client out.
No new configuration entry is needed. The App must list
`<origin>/oauth/callback` among its callback URLs; the manifest HoBo prefills
does, and an App created earlier needs it added in its GitHub settings.
`test/stateless-mcp-oauth.test.ts` runs the flow through the composed relay
to an accepted `/mcp` request and a refresh. In setup mode these routes answer
404 like the rest of `/.well-known/*`.

### Bitwarden workload access

The [Bitwarden reader](CONFIG-SERVICE.md#bitwarden-through-an-owner-operated-reader)
lets a deployment read its configuration through Vercel workload identity.
It requires an online, authorized owner host. The relay cannot change the
vault through this read-only connection.
The host verifies the token against Vercel's published JWKS through
`verifyJwt` from `@hobo/fleet-core/keys`: RS256 only, each key bound to its
`kid`, `alg` and `use`, with the team issuer, audience, `exp` and `nbf`
checked on the host clock. HoBo also checks the subject, project, environment,
approved deployment ID and token age, refuses an `iat` in the future, and
rejects reuse of a workload token.

### Setup mode

While the relay cannot start (its config-service folder is incomplete, or the
store refuses or does not answer), `/mcp` is served by the relay's
[setup-mode MCP server](../../packages/internal/providers/ci/gh-actions/README.md#setup-mode) instead of 503,
so an MCP client such as a claude.ai custom connector can connect without
credentials and read `relay_setup_status`. Only a host with a configured writer
can offer the owner a private form through `relay_setup_provide`. `/.well-known/*` answers 404 (no OAuth: the connector
connects without authorization), and `/readyz`, webhooks, the account API and
every other route still answer 503, so CI traffic is refused exactly as before.
Setup mode needs the production host name Vercel sets
(`VERCEL_PROJECT_PRODUCTION_URL`) for its origin; without it `/mcp` answers 503.
Once the relay starts, `/mcp` is the account-authenticated server again.

- **What it offers** (`src/relay-setup.ts`): every entry of the relay
  runtime configuration schema except the keys derived from the App private
  key, each checked by that entry's own parser before anything is written
  (a pasted private key whose line breaks were lost is restored first).
- **Who may write.** The relay's own identity is Viewer and stays so. Values
  are written with the store's `hobo-secret-writer` identity (Universal Auth,
  the identity HoBo's MCP capture already uses): the owner creates a client
  secret limited to one use and a few minutes in the store and types its
  client ID and secret into the same form. The relay logs in once (no retry),
  writes each accepted entry to the folder its loader reads, and revokes the
  token. An entry already there is overwritten only if its metadata has
  `managed-by` = `hobo`. The relay checks every entry before the first write:
  if one lacks the mark, nothing is written, the outcome is
  `ownership-unproven` and `remedy` lists every such entry. Add the metadata in
  Infisical to hand an entry over, or rename it. A revoke the store does not answer with `200` fails the write
  (`RevocationUnconfirmedError`, reported as `store-unavailable`), even after
  every entry was written, so no write is reported while the writer token may
  still be live. Possession of that one-use secret is the owner's
  authentication: the
  relay stores no credential and verifies nothing itself. Without an Infisical
  config source (the `env` source of local runs and previews), nothing is
  writable. If `writable` is false in production, verify the owner store
  binding and qualify a prebuilt deployment through HoBo CD. Never request
  values or store coordinates in chat.
- **What leaves the relay**: names and outcome codes only. The form's values go
  from the owner's client to the relay and on to the store; they are never in a
  tool result, an error or a log line (`test/relay-setup.test.ts`,
  [`relay-setup-mcp.test.ts`](../../packages/internal/providers/ci/gh-actions/test/relay-setup-mcp.test.ts)). The boundary is
  [`contracts/relay-setup-mcp.pact.json`](contracts/relay-setup-mcp.pact.json).
- **Statelessness.** A form's answer is a separate HTTP request that must
  reach the function instance that asked. Vercel usually routes a single
  owner's requests to one warm instance; when it does not, the form times out
  as `form-unavailable` and the owner asks again with a new one-use secret.

Queue messages and configuration follow **parse, don't validate**:
`parseRelayQueueMessage` parses a queue payload into the derived types
`RelayQueuedDelivery` and `RelayQueuedStep` (records `HostedQueueDelivery` and
`HostedLeaseStep` in [data-models](data-models/), constrained in CUE), and the
config service's entries are parsed once into `RelayRuntimeConfig`; nothing
downstream re-checks a raw value, and provider-supplied metadata does not
become routing authority.

The GitHub App, the Vercel schedule and the queue topics are actors that
submit commands to the relay: a signed delivery, a lease step, a repair tick.
The relay keeps no event-store of its own: GitHub is the system of record for
every job, and the relay's lifecycle events go out as structured logs and
CloudEvents (`HOBO_CI_EVENTS_URL`). What the cache holds are projections, the
materialized views the relay acts on: one lease record per job attempt, the
per-account in-flight index and the job-taken markers, each rebuilt from
GitHub and Vercel by deterministic name when lost. There is no snapshot to
restore; a lost cache is rebuilt. The read store for MCP and the account API
is the same cache, with the per-account change ring as its feed.

A Vercel Schedule named `hobo-ci-repair`, declared in `vercel.json`, publishes a
repair message to the private `hobo-ci` queue every 15 minutes. The target is
the queue topic, not a URL, so no shared secret is involved and nothing public
can trigger it; the consumer accepts only that schedule name. Fifteen minutes is
the shortest interval Vercel's Hobby plan allows, and that plan adds up to 15
minutes of jitter. Every deployment declares the schedule, so a deployment
outside production acknowledges the scheduler's run without working it. Normal
work uses an immediate queue wakeup, and the queue schedules a delayed
continuation for larger delivery histories. Each production tick also queues the
[stranded-run sweeps](#the-stateless-relay) until past the next tick, which is how
the relay looks every four minutes on a 15-minute schedule. `GET /ci/internal/tick` remains for an
operator's own scheduler.

Production queue messages stay pinned to their publishing deployment. Each
new callback forwards a validated wakeup to the canonical relay and acknowledges
it only after the current worker succeeds. Keep the canonical URL and the
`CRON_SECRET` in the config service stable while those messages can be retried. The
handoff does not change callbacks from deployments predating this mechanism;
retire or drain those separately. Messages expire after one hour; GitHub,
re-read by the repair tick, remains the source of truth for recovery.

The handoff is one request, never retried inside the function. Any answer but
`204` fails with `queue handoff failed: status <code>`, plus
`, retry-after <n>s` when the relay stated one: two numbers, never the response
body, a header's text or the secret. What happens next is the queue's job, set
by the consumer's `retry` policy (`@vercel/queue`'s `handleNodeCallback`
option; `redeliverRefusedWakeup` in `src/queue-forwarding.ts`):

| The callback failed with | The queue is told | Next delivery |
| --- | --- | --- |
| `503` from the relay, or the store back-off in-process | `{ afterSeconds }`: the message's lease is moved out and the callback answers `200` | After the larger of the relay's `Retry-After` and 5 s doubling per delivery of that message (5, 10, 20, 40, 80, 160), never more than 300 s |
| Any other status, a network failure, a timeout, missing configuration | Nothing: the error propagates and the callback answers `500` | The queue's default interval |

Before this, every failure was thrown straight back, and while the relay's
store was down each wakeup came round again about every 15 seconds until it
expired. The doubling is there because the relay's generic 503 says
`Retry-After: 5`: honoured alone, that would be a five-second loop. A
rescheduled message leaves no error in the queue's own log, so the consumer
writes `hobo_ci_queue_handoff_deferred` for it (see the failure log below).
`test/queue-redelivery.test.ts` runs the installed queue client against a
stand-in for the queue service and checks the lease change it sends.

A repair tick (`{"source": ..., "name": "hobo-ci-repair"}`) that fails, for
any reason, is answered `204` and dropped, because the next tick does the same
work. The reason does not matter: the first attempt after a store back-off
fails with the store's own error, not `StoreUnavailable`. That matters for old
production deployments: each keeps its own queue consumer and schedule, still
forwards to the current relay, and retries a refusal at once with the code it
was built from. Acknowledging the tick is the one thing that stops those
retries from here. A webhook delivery wakeup is never dropped; it is held as
above.

Vercel's Hobby plan is limited to personal, non-commercial use. The cache,
queue operations and Functions can incur usage charges according to the chosen
plans. A temporary deployment or Vercel Drop alone is not a durable inbound App
endpoint.

## Hosting the relay on Vercel

The relay is Vercel Functions, private queue consumers and a schedule, all
declared in `vercel.json`; its state is the cache and its configuration the
config service ([The stateless relay](#the-stateless-relay)). Node 24 is
required.

`CRON_SECRET` is required and must be at least 32 bytes. The scheduler sends it
as `Authorization: Bearer <secret>` to `GET /ci/internal/tick`; the endpoint only
queues repair. The queue handoff uses the same server-side credential for its
authenticated `POST /ci/internal/queue-wakeup`; the credential never appears in
the payload. The GitHub App is created with `hobo ci` and its credentials
(`HOBO_CI_GITHUB_APP_ID`, `HOBO_CI_GITHUB_APP_PRIVATE_KEY`,
`HOBO_CI_WEBHOOK_SECRET`) are read from the config service, as are
`HOBO_CI_GITHUB_APP_CLIENT_ID`, `HOBO_CI_GITHUB_APP_CLIENT_SECRET` and
`HOBO_CI_SESSION_KEY`, which together enable browser installation. See
[Config service](CONFIG-SERVICE.md) and
[GitHub onboarding](../../packages/internal/providers/ci/gh-actions/ONBOARDING.md).

The reviewed sibling `ci-gh-actions` workflow and bootstrap files are embedded
into the build by `scripts/generate-assets.mts`; a contract test verifies their
contents match the sources. Both asset generators format their output with the
repo-pinned Biome before writing, and the proxy bundle's `--check` mode compares
against those formatted bytes. A deployment must verify rewrites, the private queue
trigger and scheduler before production use. Contract tests run without live
GitHub or Vercel credentials. The real-process proxy shutdown test uses a
35-second Vitest deadline so cold TypeScript startup on slower filesystems is
not mistaken for a shutdown failure; its child-process timeout stays bounded
at 30 seconds.

The isolated Sandbox runner integration is configured via
`HOBO_CI_SANDBOX_ENABLED=1`, `HOBO_CI_SANDBOX_TEAM_ID`,
`HOBO_CI_SANDBOX_PROJECT_ID`, `HOBO_CI_SANDBOX_ISSUER` (the pinned Vercel
team issuer), and `HOBO_CI_SANDBOX_DOMAINS_JSON`
(an explicit hostname allowlist). `HOBO_CI_SANDBOX_PROVIDER=agent37` selects
the Agent37 guest driver instead of Vercel Sandbox (the default). Agent37
receives an injected client and fails closed when driver options are absent.
The deployed relay passes no Agent37 options, so it refuses that setting; admission
and launch there accept Vercel Sandbox offers only.
Discovery adopts only a running instance whose lease identity, pinned template,
type, region, resources, and network still match the requested pool.
Pool CPU, memory, disk and idle timeout are `PositiveQuantity` values and the
driver clock returns `EpochMs` (`@hobo/core/measure`), so a raw, fractional or
non-finite size or time does not compile; an unreadable instance start time
bills no duration.
The driver copies the domains into `network.allow` only after validating 1–100
unique lowercase DNS hostnames or leading-label wildcards; URLs, addresses,
empty lists, `allow-all`, and `deny-all` are refused. Wildcard bases require at
least three DNS labels, rejecting public-suffix patterns such as `*.com`,
`*.co.uk`, and `*.github.io`. Agent37 interprets a leading `*.` entry as the apex
and its subdomains. This path has no separate
proxy VM. The single-use GitHub JIT travels only in the named staging exec's
HTTPS body; the background start exec contains a constant script, deletes the
0600 staging file before runner launch, and uses a scrubbed environment. A stop
reports usage only after Agent37 reads the instance and confirms its deletion
with a documented `200` or `204`; a `404` from either call (the answer a key
of another Agent37 account would also get) is an error, and the lease is not reported stopped,
because the instance and its runner JIT could still be live. Tests
cover the full lifecycle through `@hobo/runners-agent37/fake`. No production
Agent37 egress observation has been captured, so this channel is built and
contract-tested, not production-proven.
GitHub runner setup, checkout, Node setup,
and artifact transfer can require `github.com`, `api.github.com`,
`codeload.github.com`, `raw.githubusercontent.com`, `nodejs.org`,
`release-assets.githubusercontent.com`, `*.actions.githubusercontent.com`,
and `*.blob.core.windows.net`. Add the hosts used by each workflow's own
dependencies and redirect targets; this list does not cover every workflow.
On the Vercel path, the only permitted wildcard patterns are
`*.actions.githubusercontent.com` and `*.blob.core.windows.net`, which GitHub
documents for runner traffic. The Azure Blob suffix includes third-party storage
accounts; enabling it permits job traffic to those accounts as well.
`HOBO_CI_SANDBOX_PLAN` defaults to `hobby`. It requires a
matching two-VM Sandbox offer with current pricing and allocation evidence. The
proxy also accepts Vercel's global issuer and the exact team-ID issuer when the
signed token matches the expected audience, team, project, and bound Sandbox.
It does not accept another team's issuer path.
The implementation creates a temporary proxy VM before the runner VM and stops both
after the job. It downloads and verifies the runner archive before uploading it to
the runner VM. Both VMs, their network usage, and quota-control calls are
included in the reservation and settlement estimate.

On October 27, 2026, [the full GitHub acceptance workflow](https://github.com/Tyler-R-Kendrick/HoBo/actions/runs/40569580252/attempts/2)
passed on a Vercel Sandbox runner: setup, checkout, Node setup, runner identity and
checked-out revision verification, artifact upload and post-job steps succeeded.
The matching relay lease recorded the job, stopped both Sandboxes, deleted the
runner and settled the measured usage. This verifies the Vercel path for that
workflow and configuration; it does not verify external runner vendors or every
workflow's dependencies. On October 29, 2026, the built product CLI repeated that
acceptance through `hobo ci rerun --wait` in
[attempt 4](https://github.com/Tyler-R-Kendrick/HoBo/actions/runs/40569580252/attempts/4).
GitHub job `123727970151` matched lease `b1c3b545-ee2b-4bfd-be2c-1a47cb4d1257`;
both sandbox stages stopped, runner deletion was confirmed and 259,321
microdollars settled against a 637,800 microdollar reservation. Before admission,
the supported rate reattestation operation refreshed expired zero-credit pricing
evidence after checking the published rates; budgets and usage accounting stayed
unchanged. Live Sandbox tests on a Pro team also verified 16 MiB
transfers through an exposed port and matched forwarding identity claims to the
guest session; see [Sandbox egress](SANDBOX-EGRESS.md). The gateway's maximum
transfer size remains unverified.
The Vercel runtime admits isolated jobs only when Sandbox is explicitly configured;
without it, readiness remains false and isolated jobs are not launched. Recovery
first fences in-flight launch states and retains ambiguous create
or registration outcomes until their identities can be recovered. It also denies
the nonisolated workflow bridge because repository visibility
could change after a shared-label runner is registered. The readiness endpoint
also requires recent worker health. The
direct Function proxy is disabled in this production composition; the separate
proxy VM handles Sandbox traffic.

The proxy byte quota is not a hard limit on the provider bill. Traffic to the
public proxy port can be billed before authentication, and network overhead,
provider metering and Function usage can differ from the estimate. CPU usage
is charged conservatively because the provider has not documented the
aggregation of its CPU metric.

Once both Sandboxes have stopped, their measured usage is available, and runner
deletion is confirmed, the relay settles the cost even if assignment is unknown;
later GitHub observations can attach the job without declaring the runner idle.
After an ambiguous GitHub JIT registration, the relay looks for the unique runner by its
deterministic name and deletes it before settling. An absent or ambiguous
lookup holds the reservation because the original request could still finish;
there is no automated operator resolution for that case yet. A VM whose create response was lost is
looked up by deterministic name and stopped; the reservation stays held until
its identity, termination and usage are proven.

### Sandbox launch rules

These rules keep a job from running twice, a credential from leaving its VM and a
reservation from being released early. Keep them when changing the launch or stop
code.

- **Record the intent first.** Creating a VM, starting the proxy and starting the
  runner are not idempotent. The controller stores each intent on the lease before
  the call. It never retries a start whose answer was lost; it stops that session.
- **Address one session.** Commands go to a specific Vercel `Session`, and lookups
  pass `resume: false`. `Sandbox.runCommand` resumes a stopped Sandbox, which could
  start a second VM.
- **Prove the stop.** A stop is confirmed only when the Sandbox has exactly the
  expected session, that session has ended and Vercel reports its full usage. With
  more than one session, a copy could still be running. Missing usage is an
  uncertain outcome, never zero.
- **Only a 404 means there is no Sandbox.** A lookup that fails in any other way is
  an error. Reading it as absent would let a rebuild admit a running job again.
- **Use a fresh VM for one runner.** The runner bootstrap is only for a new,
  nonpersistent Sandbox and one ephemeral runner. Preparation must succeed before
  the relay asks GitHub for a JIT registration.
- **Keep the scripts constant.** No workflow data or credential is interpolated into
  the preparation or start script. The JIT configuration travels as a mode-0600
  file, never in the arguments or environment of a Vercel command. The proxy's quota
  token travels the same way, only to the proxy VM.
- **In-VM guards are a second line.** The runner's `.hobo-ci-started` directory and
  the proxy's `.hobo-ci-proxy-started` file stop a second start in the same VM. They
  do not replace the intent on the lease.
- **Bind before use.** The proxy forwards nothing until the relay has bound it to the
  guest's session, and it accepts one binding.
- **A proxy server error ends the proxy**, also after it has begun to serve. The
  readiness check runs inside the VM because the start command returns before the
  proxy listens. If Vercel has no exit code for the proxy process, the check reports
  `timeout`, because that does not prove that the process stopped.
- **Charge the team that pays.** An offer's `providerAccountId` must equal
  `HOBO_CI_SANDBOX_TEAM_ID`, because the free units belong to that Vercel team.
- **Never allow `*`.** Vercel sends traffic that names no domain past the forwarding
  proxy under a catch-all, so `HOBO_CI_SANDBOX_DOMAINS_JSON` refuses it.

The Sandbox launch, proxy and repair worker lines (`hobo_ci_sandbox_launch_failure`,
`hobo_ci_proxy_start_failure`, `hobo_ci_proxy_denied`, `hobo_ci_worker_failure`)
carry fixed names, a lease id and numbers. Do not add exception text to them: it can
hold tokens, connection URLs or webhook data. The proxy logs each denial category
once, so hostile traffic cannot fill the log.

### Embedded runner assets

The managed relay embeds the reviewed Actions host workflow and standalone
bootstrap from `@hobo/ci-gh-actions`. Builds, type checks and tests generate
`src/_generated-assets/relay-assets.ts` locally. The repository tracks the
reviewed sources. `test/relay-assets.test.ts` compares the embedded strings
with the source bytes, and `scripts/generate-assets.mts --check` checks the
generated module before the package tests run.
The relay uses tsrs for both type checking and emission.
Turbo hashes the root `biome.json` for the relay build because its ignore
settings determine whether Biome formats the generated module. To check the
cache inputs, run `pnpm exec turbo run build --filter=@hobo/relay --dry=json`
and look for `../../biome.json` in the relay build inputs.
The batch release build runs `build:generate-local` before compilation. This
step must be the same prefix of both `build` and `build:verify-generated`.
Every generator still has a matching `--check` step after compilation.
The generator, that test and the other tests reading files outside this app
find them through `repoPath` and `repoRoot` from
[`@hobo/repo-root`](../../tools/repo-root), so they hold wherever the app lives.
The sandbox proxy bundle also lives in `src/_generated-assets/`: this directory
keeps non-protobuf generators out of the protobuf-owned `src/_generated/` tree.
The local persistent listener can wait without an age-based deadline; the
embedded hosted bridge still supplies and enforces its lease timeout.

### Liveness and readiness

`/healthz` answers 200 from the process alone; `/readyz` reports the config
service, the cache, the execution host and the repair evidence (see the probes
in [The stateless relay](#the-stateless-relay)).

After a production deploy, `hobo ci deploy` requires the production domain's `/healthz`
to name the commit and its `/readyz` to answer 200. It probes no other route: the fleet
verdict probe went with the verdict routes
([Fleet verdict operations](#fleet-verdict-operations)).

With `HOBO_CI_EVENTS_URL` set, each failure below is also delivered as a CloudEvent (see the
[runner queue runbook](../../packages/internal/ci/core/RUNNER-QUEUE.md)).

### Failure log

Every path that refuses a request with a fixed 503 body also writes one JSON line to stderr, so the
platform's runtime logs show why. The log is the relay's (`@hobo/ci-gh-actions` `src/failure-log.ts`),
so every host of the relay writes the same lines; `hobo_ci_relay_init_failed` is this host's own. Before this the relay failed silently: a relay that could not
start looked like a relay nobody was calling.

| Event | When | Fields |
|---|---|---|
| `hobo_ci_relay_init_failed` | Startup failed (the config service, the configuration or the cache binding); every request but `/healthz` answers 503 until it succeeds | `stage`: `stateless` |
| `hobo_ci_relay_request_failed` | A request threw after startup | `method`, `route`, `headersSent` |
| `hobo_ci_webhook_ingest_failed` | A signed delivery could not be committed (GitHub redelivers) | `event` |
| `hobo_ci_control_failed` | An account or registration API call threw | `method`, `route` |
| `hobo_ci_ready_check_failed` | The readiness check itself threw | none |
| `hobo_ci_queue_handoff_deferred` | The queue consumer could not hand a wakeup over (relay `503`, or store back-off) and asked the queue to redeliver it later | `status` (0 when the back-off was raised in-process), `afterSeconds`, `deliveryCount` |

Each line carries the error's class, its message and its cause's message, with URL credentials and
anything shaped like a token removed and the text capped at 300 characters. A route has its
identifiers replaced. One line per event name is written every 10 seconds per instance; `suppressed`
counts the ones held back since the last line. No request body, header or credential is logged, and
a failing logger never changes the response. The queue consumer's `hobo_ci_queue_binding` line
names only the topic and consumer group, never a payload or receipt handle. When the
error or its cause is a database refusal, the line also carries its five-character SQLSTATE as
`sqlstate` (for example `28P01` for a rejected password).

## Fleet verdict operations

This relay no longer serves fleet verdicts. `GET`/`PUT /v1/fleet/verdicts/{owner}/{repo}` and
`GET /v1/fleet/reporters/{owner}/{repo}` answer 404, nothing is kept on the cache for them, and the
reporter enrollment, kill switch and daily allowance are gone
(ADR-0181, which supersedes ADR-0180's hosted
transport). The relay ignores the retired config-store keys
`HOBO_CI_FLEET_REPORTERS_JSON`, `HOBO_CI_FLEET_VERDICT_SERVING` and
`HOBO_CI_FLEET_VERDICT_DAILY_BLOCK_MINUTES` on startup. A runner's health is its own `Observation` as a member of fleet `hobo`, read through
`@hobo/fleet-core/client` (see [No fleet verdicts](#the-stateless-relay) above). In this repository's
workflows, RelayRunner relays choose the runner for most jobs, and the repository's routing script,
`scripts/ci/route-runner.mts`, does not ask this relay for a route. Operating the fleet itself is
covered by the [fleet runbooks](../../docs/runbooks/fleet/index.md).

Its Vitest configs import the shared settings from the root `vitest.config.ts`
or `vitest.core.config.ts`, never from the repository's `scripts/` through `../`.

Tests that start git import
[`isolated-git-environment`](../../test/setup/isolated-git-environment.ts) first, so a
`GIT_DIR` inherited from a Git hook cannot send their `git init`, `git config` or
`git commit` to the checkout being committed.

Vitest shares modules across ordinary Relay tests. Files that import the Relay
entry point or reset the module registry belong in the isolated project in
`vitest.config.ts`. The queue binding logger, for example, reports only once
per instance. Check file-order independence with
`vitest run --sequence.shuffle.files --sequence.seed=6521`.

## Hosted runner settings

Open `/ci/providers` at the configured HTTPS origin. Complete owner login,
install the chosen runner service, and grant it the intended repositories.
Use the dashboard to select the repository IDs, platform labels, public
visibility policy and routing priority. The owner session can expire or sign
out without losing these settings.

The stateless service uses its private Vercel Blob binding (`BLOB_STORE_ID`).
The storage key includes both the relay origin and the owner account. A save
archives the previous settings and conditionally updates the current version.
Each save has a unique ID so the relay can confirm a retried write after a
lost reply, even when another session submits identical settings. Reload on
a version conflict. A fresh routing request reads the current
version directly. The hosted service requires this binding for durable
settings. Keep provider credentials in the owner store.

Copy the dashboard workflow into the repository once. It authenticates the
route job to `POST /ci/providers/route` with a GitHub Actions OIDC token.
The relay verifies the installation, active run and repository before
returning a label for the dependent job. This path needs no bridge offers.
A provider that stopped picking up jobs is skipped until a trial job starts. When
the account has an enabled offer for a label, jobs that name the label count
against its slots and budget, and a full provider is skipped too.
It can consume GitHub and vendor minutes. Review billing and repository
permissions with the vendor before enabling it.

The repeated-interrupt test starts a real Turbo task. A one-shot listener in the
CLI process sends the second SIGINT on the next tick after the first handler
runs. This keeps the second signal independent of how fast pnpm stops the task.
