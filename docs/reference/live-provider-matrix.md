---
type: Reference
title: "Live provider readiness matrix"
description: "Honest matrix of production cloud/CI/IaC adapters: realize vs apply, credential gates, and what is still mock/in-memory. Complements ship residual H-E5."
tags: [hobo, reference, providers, honesty]
---

# Live provider readiness matrix

> **Purpose.** Stop reading “package exists” as “live multi-cloud apply works.”  
> **Residual:** full multi-cloud live apply remains **H-E5**.  
> **Default product lane:** `hobo up` runs the app in a local worker or your approved containers. It calls no provider. The infrastructure engine behind `hobo drift` and `hobo import` stays an in-memory Pulumi stand-in until you turn on a live path.  
> **Labels:** `plan`, `up`, `down` and `dev` name where they ran ([labels](https://hobo-labs.github.io/HoBo/guide/status/#how-hobo-labels-a-run)). A row here is not a passing live run, so no target counts as verified from this page.

## Legend

| Level | Meaning |
|---|---|
| **IR / realize** | Emits `hobo.iac-program/v1` (or equivalent) — no cloud API call |
| **Cred-gated apply** | Live HTTP/API path when tokens present; offline otherwise |
| **In-memory** | Deterministic offline stand-in for the infrastructure engine |
| **IR only** | Plans and emits IR. The row says why no live apply is recorded |
| **Plan-only product** | Declared in a Yard catalog without a resolver ([list and reasons](#plan-only-products)) |

A credential-gated live lane reads its credential as an `owner://<NAME>` entry through the owner's store session (`apps/cli/src/owner-store-session.ts`), never from an environment variable or an `env://` locator, so the lanes live in `@hobo/cli` and run with `pnpm --filter @hobo/cli test:live`. Each lane skips, naming the entry, until HoBo MCP's `choose_secret_store` has established that session; a live run needs the owner. The variables a lane still reads name only the resource it observes.

> **Not a readiness claim:** the [PostgreSQL backend catalog](https://github.com/Hobo-Labs/HoBo/blob/3e96e0a51e5f0d286cd9639898913ae0d304c8ba/docs/design/postgres-backend-catalog.md)
> names managed and self-hosted PostgreSQL offerings from cited vendor
> documentation only. It provisions nothing and adds no row to this matrix.

## Cloud providers (`packages/internal/providers/`)

| Adapter | Realize IR | Live apply | Notes |
|---|---|---|---|
| `@hobo/cloud-cloudflare` | Yes | **Anonymous temporary** | Temporary Accounts (`provisionTemporaryEnvironmentStation`); composed permanent-token deploy stays operator-only |
| `@hobo/cloud-lakebed` | Yes | **Anonymous temporary** | Deploy-driver (ADR-0127) + anonymous `lakebed deploy` / injectable transport — **never** `LAKEBED_TOKEN` on Examples path |
| `@hobo/cloud-vercel` | Yes | **Credential-gated deployment** | The static deployment resolver uses a scoped REST credential. The temporary Station adapter requires an explicitly supplied Drop transport. Its default CLI transport refuses authenticated deployment as an anonymous stamp. |
| `@hobo/cloud-netlify` | Yes | **Anonymous CLI / Drop** | `netlify deploy --allow-anonymous` (+ injectable transport); the Examples page publishes through Netlify Drop without an account and **never** reads `NETLIFY_AUTH_TOKEN` |
| `@hobo/cloud-browser-wasm` | Yes | Local temporary | The Examples page runs apps in the reader’s tab |
| `@hobo/cloud-webernetes` | Yes | Local temporary | Covered by package tests. The Examples page doesn’t offer this target |
| `@hobo/cloud-kubernetes` | Yes | Cred-gated / local | Placement driver (`provisionWorkload`, not a resolver) targets a real apiserver through an injected transport (`kubectl proxy` opt-in); the placement driver has offline coverage. Also ships convergent apiserver `ResourceResolver`s for its catalog product ids (count: `providerParity()` in `@hobo/cloud-defaults`, pinned in its [README parity block](../../packages/internal/providers/cloud/defaults/README.md#parity-how-far-each-namespace-is-proven)) (Deployment, StatefulSet, DaemonSet, Job, CronJob, Service, Ingress, PVC, Secret) — the [opt-in live tests](../../packages/internal/providers/cloud/kubernetes/README.md#repeat-the-live-checks) ran a Service lifecycle and a Deployment rollout with real Pods on a disposable one-node k3s v1.34.2 cluster, and the `pinned-images-docker` CI lane repeats them; no managed cluster was used, and the remaining catalog entries have fake-transport proof. The Secret's contents arrive through the injected `resolveSecretData(logicalId)` and never through `desired`; outputs publish the key names and the `k8s://` locator, never a value, and a rotation converges by comparing encoded values in memory so neither version is rendered anywhere. `realize()` emits `hobo.iac-program/v1` (the old driver document stays as `kubernetesDriverProgram()`). Catalog is built-ins only — `data`/`kv`/`queue`/`topic` need operators. **Not** an Examples OOB station target |
| `@hobo/cloud-aws` | Yes | No default | IR only: no run on a real account is recorded, because one needs the account owner's credentials and spends their money. Ships SigV4-signed `ResourceResolver`s for part of its catalog (`AWS_RESOLVED_PRODUCT_IDS`; count: `providerParity()` in `@hobo/cloud-defaults`, pinned in its [README parity block](../../packages/internal/providers/cloud/defaults/README.md#parity-how-far-each-namespace-is-proven)) — proven over a fake transport, and all but SQS and SQS FIFO also against the official AWS Emulator (`aws-emulator` CI lane). A deploy routed through the Yard still fails closed, because no Resource Definitions are registered |
| `@hobo/cloud-gcp` | Yes | No default | IR only: no run on a real account is recorded, because one needs the account owner's credentials and spends their money. Ships HTTP `ResourceResolver`s for part of its catalog (`GCP_RESOLVED_PRODUCT_IDS`; count: `providerParity()` in `@hobo/cloud-defaults`, pinned in its [README parity block](../../packages/internal/providers/cloud/defaults/README.md#parity-how-far-each-namespace-is-proven)) — **fake-transport proof only**. A deploy routed through the Yard still fails closed, because no Resource Definitions are registered |
| `@hobo/cloud-azure` | Yes | No default | IR only: no run on a real account is recorded, because one needs the account owner's credentials and spends their money. Ships ARM `ResourceResolver`s for part of its catalog (`AZURE_RESOLVED_PRODUCT_IDS`; count: `providerParity()` in `@hobo/cloud-defaults`, pinned in its [README parity block](../../packages/internal/providers/cloud/defaults/README.md#parity-how-far-each-namespace-is-proven)) — **fake-transport proof only**. A deploy routed through the Yard still fails closed, because no Resource Definitions are registered |
| `@hobo/cloud-digitalocean` | Yes | No default | IR only: no run on a real account is recorded, because one needs the account owner's credentials and spends their money. Ships `ResourceResolver`s for its catalog product ids (`DIGITALOCEAN_RESOLVED_PRODUCT_IDS`; count: `providerParity()` in `@hobo/cloud-defaults`, pinned in its [README parity block](../../packages/internal/providers/cloud/defaults/README.md#parity-how-far-each-namespace-is-proven)) across three guarded surfaces: bearer-token against `api.digitalocean.com/v2`; **Spaces over SigV4** on its own host with its own key pair; and **Functions over OpenWhisk** on the namespace's own `faas-*.doserverless.co` host with the namespace's own Basic credential. App Platform workers and jobs converge by **read-modify-write on the owning app's spec** (`PUT /v2/apps/{id}`); they never create the app, and everything they do not own is carried through the write. A function converges through `PUT /api/v1/namespaces/{ns}/actions/{name}?overwrite=true`, which is create-or-replace and therefore idempotent; the namespace host is read from the control plane, shape-checked, and then guarded as an exact host. **Fake-transport proof only**, including the dedicated server HoBo rents from an accepted offer through the Droplet, VPC and firewall resolvers. A deploy routed through the Yard still fails closed: the Droplet's Resource Definition has unproven conformance, and the other products have no definition. `queue`/`topic`/`secretRef` carry no rows: DigitalOcean sells no first-party queue or secret store |
| `@hobo/cloud-hetzner` | Yes | No default | IR only: no run on a real account is recorded, because one needs the account owner's credentials and spends their money. Ships `ResourceResolver`s for its catalog product ids (`HETZNER_RESOLVED_PRODUCT_IDS`; count: `providerParity()` in `@hobo/cloud-defaults`, pinned in its [README parity block](../../packages/internal/providers/cloud/defaults/README.md#parity-how-far-each-namespace-is-proven)) across three guarded hosts: Cloud Server, Load Balancer and Volume on `api.hetzner.cloud/v1`; **Object Storage over SigV4** on `<location>.your-objectstorage.com`; and the **Storage Box on `api.hetzner.com/v1`**, the unified host Hetzner moved it to, with the same bearer-token scheme as the Cloud API. Its create password arrives through the injected `resolveStorageBoxPassword(logicalId)` and never through `desired`. **Fake-transport proof only**. Robot (`HETZNER_EXCLUDED_SURFACES`) stays unreachable — dedicated-server administration behind the web console password, which nothing catalogued here needs. Five slots carry no rows — no managed database, cache, queue, topic or secret store |
| `@hobo/cloud-hostinger` | Yes | **Adopt-only** | IR only: no run on a real account is recorded, because one needs the account owner's credentials and spends their money, and a VPS or hosting plan has to be bought by hand first. Ships `ResourceResolver`s for its catalog product ids (`HOSTINGER_RESOLVED_PRODUCT_IDS`; count: `providerParity()` in `@hobo/cloud-defaults`, pinned in its [README parity block](../../packages/internal/providers/cloud/defaults/README.md#parity-how-far-each-namespace-is-proven)): VPS and DNS zone on `/api/vps/v1/` and `/api/dns/v1/`, and web hosting, static site and MySQL on `/api/hosting/v1/`. Buying stays impossible: the guard does not allowlist `/api/billing/v1/`, a VPS is adopt-only, and a website create requires `desired.orderId` — a plan the account already owns. `delete()` on a VPS refuses (it would cancel a paid plan). The MySQL user password arrives through the injected `resolveDatabasePassword(logicalId)`, never through `desired`. **Fake-transport proof only** |
| `@hobo/cloud-kafka` | Capability | N/A messaging | Not a full cloud Yard provider |
| `@hobo/data-convex` | Yes | Cred-gated | `realize` → `applyDriverProgram`. Anonymous self-hosting fails closed when no supported host is available. The read-only live lane `apps/cli/test/live-convex.test.ts` (`pnpm --filter @hobo/cli test:live`) observes one deployment with `owner://CONVEX_TEAM_ACCESS_TOKEN` from the owner store session and skips without that session or without `CONVEX_LIVE_TEAM_ID`, `CONVEX_LIVE_PROJECT_ID`, `CONVEX_LIVE_DEPLOYMENT_NAME` and `CONVEX_LIVE_DEPLOYMENT_TYPE` |
| `@hobo/cloud-npm` | Resolver (`npm.package-version/v1`) | **Cred-gated, read-only live lane** | HoBo.CD realizer (ADR-0182: D6, I14): publishes a build tarball to npmjs, GitHub Packages or Verdaccio, moves dist-tags for promotion, deprecates on delete (unpublish refused). Credential modes: `token`, or `oidc-trusted-publishing` (npmjs). Offline against a recorded registry world; the live lane (`apps/cli/test/live-npm.test.ts`, `pnpm --filter @hobo/cli test:live`) observes one published version with `owner://NPM_TOKEN` from the owner's store session, and skips until that session is established and `HOBO_NPM_LIVE_REGISTRY`, `HOBO_NPM_LIVE_PACKAGE`, `HOBO_NPM_LIVE_VERSION`, `HOBO_NPM_LIVE_DIST_TAG` and `HOBO_NPM_LIVE_TARBALL` name the version; `HOBO_NPM_LIVE_PROMOTE_TAG` opts into one real dist-tag move. Registered in the `@hobo/cli` production hosting catalog (scope `npm://registries/<origin>`) |
| `@hobo/cloud-oci-registry` | Resolver (`oci-registry.image/v1`) | **Cred-gated, read-only live lane** | HoBo.CD realizer: copies an image or index by digest (mount, or upload from the artifact store) to any distribution-spec registry (GHCR, Docker Hub, ECR, Artifact Registry, Harbor, Zot), writes declared tags and copies referrers. Credential: basic, bearer or anonymous, exchanged at an allowlisted token realm. Offline against a fake registry; the live lane (`apps/cli/test/live-oci-registry.test.ts`) observes one image with `owner://OCI_REGISTRY_PASSWORD` from the owner's store session, and skips until that session is established and `HOBO_OCI_LIVE_HOST`, `_REPOSITORY`, `_DIGEST`, `_REALM` and `_USERNAME` name the image. In the `@hobo/cli` catalog (scope `oci-registry://registries/<host>`), source registries pull anonymously or by same-host mount; a per-source pull credential is not catalogued yet |
| `@hobo/cloud-github` | Resolver (`github.pages-site/v1`) | **Cred-gated, read-only live lane** | HoBo.CD GitHub Pages realizer: publishes a static-site tree build to one repository's Pages branch, or through the Pages deployments API (needs the workflow OIDC token). Credential: a GitHub token with `contents: write` and `pages: write`. Offline against a recorded GitHub world; the live lane (`apps/cli/test/live-github-pages.test.ts`) reads with an installation token of HoBo's GitHub App, minted through the owner's CI store session (`github-app://<owner>/<repo>`), and skips until that session is established and `HOBO_GITHUB_PAGES_LIVE_OWNER`, `_REPO` and `_BRANCH` name the site. In the `@hobo/cli` catalog (scope `github://apis/<api base>/accounts/<account>`); the deployment OIDC token is an auxiliary lease on the same account. Distinct from the `@hobo/runners-github` CI runner |
| `@hobo/cloud-railway` | Resolver (`railway.service/v1`) | **Cred-gated, read-only live lane** | Offline against recorded Railway GraphQL interactions; the live lane (`apps/cli/test/live-railway.test.ts`) observes one deployment with `owner://RAILWAY_PROJECT_TOKEN` from the owner's store session, and skips until that session is established and `RAILWAY_LIVE_PROJECT_ID`, `RAILWAY_LIVE_ENVIRONMENT_ID`, `RAILWAY_LIVE_SERVICE_ID` and `RAILWAY_LIVE_DEPLOYMENT_ID` name the deployment |
| `@hobo/training-ax` / `agentv` | Eval | N/A | AI-eval adapters |

The committed hello-bindle fixture has two operator-run lanes in
`apps/cli/test/live-hello-bindle.test.ts` (`pnpm --filter @hobo/cli test:live`). Each checks what it
deployed and then deletes it, also when the check fails:

- `HOBO_HELLO_LIVE_CLOUDFLARE_ACCOUNT_ID` selects the Worker lane. It uploads `hobo-hello-bindle-<run>` with
  `owner://CLOUDFLARE_API_TOKEN`, waits for `/hello` on workers.dev and deletes the script.
- `HOBO_HELLO_LIVE_VERCEL_TEAM_ID` selects the Vercel lane. It creates the project `hobo-hello-bindle-<run>` with
  `owner://HOBO_CD_VERCEL_TOKEN`, the entry `hobo cd up` writes, waits until Vercel reports its preview `READY`
  and deletes the project with the deployment. It does not request the page, because a project can put its
  preview URLs behind a sign-in.

A lane with no setting skips. A selected lane fails without the owner's store session. Neither runs on a schedule.

Shared temp contract: `hobo.temporary-environment-station/v1` in `@hobo/core` (`temporaryStationToAnonymousSessionShape` aligns with broker `AnonymousSessionResult`).

## Data engines (`packages/data-*`, ADR-0177)

Each engine implements the `@hobo/data-core` SPI and is run against one conformance kit
([data-engines-continuous-migration](https://github.com/Hobo-Labs/HoBo/blob/3e96e0a51e5f0d286cd9639898913ae0d304c8ba/docs/design/data-engines-continuous-migration.md#9-verification)). "Live"
here means the kit ran against a real server. The kit grows as defects are found, so this section
gives no case or test counts; each run's counts are in that run's CI log, and
[§9 "What each engine skips"](https://github.com/Hobo-Labs/HoBo/blob/3e96e0a51e5f0d286cd9639898913ae0d304c8ba/docs/design/data-engines-continuous-migration.md#what-each-engine-skips) lists
the skipped cases. What follows states which cases each engine skips and why.

| Engine package | Default lane | Live lane | Notes |
|---|---|---|---|
| `@hobo/data-sqlite` | **Real** — every test opens SQLite files | same | SQLite ↔ SQLite passes every case that applies and skips only the native cases (SQLite declares no native profile) and the size case (it states no `maxRecordBytes`); the kit also passes cross-engine with the reference engine in both directions. Capture is a transactional outbox; the fence is entry-point |
| `@hobo/data-postgres` | Offline: decoder against recorded `pgoutput` bytes, statement and type tests, the executor Pact | **Cred-gated**: `HOBO_TEST_POSTGRES_URL` (needs `wal_level=logical`) | PostgreSQL ↔ PostgreSQL passes every case that applies, the native and crash-window cases included, and skips only the size case (it states no `maxRecordBytes`). The live lane also runs the kit against the reference engine and the cross-engine files with SQLite and MongoDB, both directions. Only PostgreSQL 16 is run; the SQL needs 14+. No driver dependency — an injected executor |
| `@hobo/data-mongodb` | Offline: the whole kit over an in-memory executor | **Cred-gated**: `HOBO_TEST_MONGODB_URL` (needs a replica set) | Against a one-member replica set, MongoDB ↔ MongoDB passes every case that applies and skips the native cases and the cases that need the `schema` port (MongoDB declares neither). One case is reported `declared-limit`, not passed: `capture.acknowledged-positions-are-final`, under `MONGODB_CAPTURE_ACKNOWLEDGE_RELEASES_NOTHING`. The live lane also runs the cross-engine files with SQLite and PostgreSQL, both directions. Sharded clusters and failover are untested. No driver dependency — an injected executor |

The [hosted upgrade rollout](../../packages/internal/core/trails/README.md#hosted-upgrade-rollout) in
`@hobo/trails` has a live suite under the same `HOBO_TEST_POSTGRES_URL`. It treats four PostgreSQL
databases as Yards and keeps both journals and the controller lease in a fifth. It checks by SQL a rollout
that completes after a controller crash, one that restores every Yard after a later Yard fails, and one
that rejects when erasures cannot be replayed and replays them on a rerun. Its release swap and health
probe are test ports, so no hosting provider is exercised.

CI provides both servers in one job. `Live data engines` in `.github/workflows/hobo-ci.yml` starts a
digest-pinned PostgreSQL 16 (`wal_level=logical`, `fsync=off`) and a one-member MongoDB 8 replica set as sibling
containers — the images are pinned in `packages/internal/data/core/deploy/live-engine-images.json`, the same
ones the compose file runs — and runs `pnpm run test:data-live` against them. It runs on a pull
request whose diff reaches the live suites, and on a manual dispatch; never on a schedule, and not in the merge
queue, and it blocks a merge only if the branch ruleset lists it as required. A regression in live
change capture, in the fence under real concurrency, or in the native path is therefore caught on
the pull request that touches those packages, and not otherwise. The PostgreSQL servers CI starts
run without fsync: they are thrown away with their container, and `DROP DATABASE` would otherwise make a test
wait for the disk to take every file the suites before it wrote. An intermittent failure once seen in the live PostgreSQL lane was traced to a
replication slot created at a bad moment and is fixed by proving a slot decodable before use; the
residual is the table-sync slots PostgreSQL creates itself
([honest limits](https://github.com/Hobo-Labs/HoBo/blob/3e96e0a51e5f0d286cd9639898913ae0d304c8ba/docs/design/data-engines-continuous-migration.md#10-honest-limits)).

**Native logical-copy, live.** `migration.postgres.logical-copy/v1` is the one native realization
any engine declares. Its live proof is `packages/internal/data/postgres/test/native-live.test.ts`, which
creates one extra database on the server it is given and moves a dataset between the two databases
under concurrent writers: digest-equal, fenced, flipped once, nothing left behind. The figures it
prints are in each run's log. That proof is **one cluster, two databases, PostgreSQL 16 only**. The
target role must also be able to turn statement logging off for its own transaction on a server that
logs statements, or the subscription is refused rather than have the source connection string
logged. Not tested: any other PostgreSQL version; an initial copy longer than the poll budget on a real
server; cleanup when the source is unreachable, against a real server; open-schema datasets
natively; a network failure mid-copy; a native `offline-copy` on a real engine (none declares one).

**Two hosted servers.** `apps/cli/test/live-postgres-replication.test.ts`
(`pnpm --filter @hobo/cli test:live`) runs the kit's native cases from one PostgreSQL server to
another, then folds a poison event twice through the event store `hobo cd` opens and expects one
quarantine marker. It reads `owner://POSTGRES_LIVE_SOURCE_PASSWORD` and
`owner://POSTGRES_LIVE_TARGET_PASSWORD` from the owner store session, and skips until that session is
established and `HOBO_POSTGRES_LIVE_SOURCE_URL` and `HOBO_POSTGRES_LIVE_TARGET_URL` name the servers,
without passwords and with `sslmode=require` as the only parameter. The two must be different
clusters. Each server needs PostgreSQL 16 or later,
`wal_level=logical`, and a role that may create databases, replicate and create subscriptions
(`CREATEDB`, `REPLICATION`, `pg_create_subscription`). The target server must be able to reach the
source. The lane creates one database on each server and drops both, with any subscription,
publication or slot left in them, whether or not it passes; a killed process leaves databases named
`hobo_hosted_*`. Its steps passed on 2026-12-23 between two local PostgreSQL 16 clusters, as a
superuser and as a role with only those grants. **It has not run against hosted servers.**

To run both live lanes locally:

```bash
docker compose -f packages/internal/data/core/deploy/compose.live-engines.yml up -d --wait
pnpm run test:data-live
docker compose -f packages/internal/data/core/deploy/compose.live-engines.yml down -v
```

`test:data-live` defaults the two URLs to the compose ports and honours values already set, so it also
works against servers started another way. It calls `pnpm --filter … test` rather than turbo on
purpose: turbo passes `HOBO_*` through without keying its cache on them, so a cached offline result
could be replayed as if it were a live one.

## Plan-only products

These products are declared in a provider's Yard catalog, but its package has no
resolver that could create, read or delete them. None has a registered Resource
Definition either, so a plan through a Yard that binds one is refused. The table
covers the resolver packages only: `@hobo/yard-aws` builds ECS services and
CloudFront sites through Alchemy instead. The parity test in `@hobo/cloud-defaults` fails when a product gains or
loses a resolver without a change here. Cloudflare, DigitalOcean, Hetzner,
Hostinger and Kubernetes have a resolver for every product in their catalogs.

<!-- plan-only:begin -->

| Product | Why it stays plan-only |
|---|---|
| `aws.amplify-hosting/v1` | Creation needs a connected repository and returns a new app each time, with no list-by-name to converge on |
| `aws.api-gateway/v1` | Each create call mints a new API id and names are not unique, so a retry would create a second API |
| `aws.app-runner/v1` | Creation needs an image or repository connection and returns a new service each time, with no list-by-name to converge on |
| `aws.aurora-serverless-postgres/v1` | The binding names no DB subnet group or security group. A resolve request cannot carry a password, and managed passwords need KMS and Secrets Manager support |
| `aws.cloudfront-site/v1` | Each create call returns a new distribution, and its caller reference cannot serve as an identity |
| `aws.ebs-volume/v1` | A volume needs its instance's Availability Zone, which the binding does not name |
| `aws.ec2-instance/v1` | An instance needs a security group the binding cannot name, and its subnet and image are optional there; choosing them would be a network decision HoBo may not take |
| `aws.ecs-service/v1` | Needs a cluster, a task-execution role and a network the binding does not name |
| `aws.ecs-task/v1` | Needs a cluster, a task-execution role and a network the binding does not name |
| `aws.eks-deployment/v1` | It is an object of the cluster's Kubernetes API, which the AWS transport cannot reach |
| `aws.elasticache-redis/v1` | Needs a cache subnet group and a security group the binding does not name |
| `aws.rds-mysql/v1` | The binding names no DB subnet group or security group. A resolve request cannot carry a password, and managed passwords need KMS and Secrets Manager support |
| `aws.rds-postgres/v1` | The binding names no DB subnet group or security group. A resolve request cannot carry a password, and managed passwords need KMS and Secrets Manager support |
| `azure.aks/v1` | The binding describes a Kubernetes Deployment and Service, which live behind the cluster's API and not Azure Resource Manager |
| `azure.api-management/v1` | Creation routinely takes 30 to 45 minutes and needs a publisher name and email the binding does not name |
| `azure.app-service/v1` | A site needs an App Service plan the binding does not name |
| `azure.functions/v1` | A Functions app needs a plan the binding does not name and a storage connection string, which is credential material |
| `azure.managed-disk/v1` | The disk options describe size and SKU but do not identify the virtual machine to attach the disk to |
| `azure.postgres-flexible/v1` | Creation needs an administrator login and password, which a resolve request may not carry |
| `azure.sql-database/v1` | Its parent server needs an administrator login and password, which a resolve request may not carry |
| `azure.static-web-apps/v1` | Without a repository and its token the created site is empty |
| `azure.virtual-machine/v1` | Needs a network interface the binding cannot name, and its subnet and image are optional there |
| `gcp.api-gateway/v1` | An API config is immutable, so every change would need a new, invented name |
| `gcp.app-engine/v1` | A service exists only once a version is deployed, and versions carry ids the server assigns |
| `gcp.cloud-functions/v1` | Deploying uploads source to a URL minted per call, and the source is not part of the request |
| `gcp.cloud-storage-site/v1` | The bucket alone would not serve the site: the CDN also needs a backend bucket, a URL map, a proxy and a forwarding rule |
| `gcp.compute-engine-instance/v1` | An instance needs a zone, a network and an image, which are optional in the binding; no resolver that refuses a missing one is written yet |
| `gcp.firestore/v1` | Location and mode are fixed at creation, and deletion needs a protection override the package does not model |
| `gcp.persistent-disk/v1` | A disk needs its instance's zone, which the binding does not name |
| `vercel.edge-function/v1` | Functions ship inside a deployment; no endpoint creates one on its own |

<!-- plan-only:end -->

## IaC engines (`packages/iac/`)

| Adapter | Default | Live |
|---|---|---|
| `@hobo/iac-pulumi` | **In-memory** Automation stand-in | `HOBO_PULUMI_LIVE=1` (+ engine binary/module). Its programs and `file://` state go in `HOBO_PULUMI_WORKDIR`, which is kept; without it, in a `hobo-pulumi-live-*` directory **deleted when the process exits**, said on one `hobo:` line on stderr. Set `HOBO_PULUMI_WORKDIR` to keep the state |
| `@hobo/iac-terraform` | Offline/test | CLI engine when binary present |
| `@hobo/iac-crossplane` | Offline/test | Cluster-gated |

## Runtimes

| Runtime | Status |
|---|---|
| `runtime-local` | Default durable SQLite Camp |
| `runtime-wasm` | Real Wasmtime path when toolchain present |
| `runtime-oci` | kubectl transport when cluster available |
| `runtime-cloud-native` | Serves through a provider the host installs (`createCloudNativeRuntimeHost({ providers })`) and refuses an unregistered one. The default is an in-process local mock. `@hobo/cloud-cloudflare` supplies a provider that stays unready until its token is verified; its proof uses an injected `fetch` |
| `runtime-dapr` / `runtime-browser` | Specialized |

## HoBo's own release targets (release builds through `@hobo/cd-core`)

HoBo releases itself through HoBo CD
([`release-channels.md`](../../apps/cli/CD.md#hobo-releases-through-hobo-cd)).
Every artifact family is recorded as builds and promoted
`hobo-release/<family>-candidate` -> `hobo-release/<family>-stable` by the
`hobo cd` composition, with the topology
[`scripts/release/train.delivery.ts`](../../scripts/release/train.delivery.ts)
(`--yard`). Each Camp is realized by the catalog resolver realizer
(`apps/cli/src/provider-hosting-catalog.ts`, `cd-runtime.ts`): the
provider's shipped `ResourceResolver`, no shell, no new port method, the
Camp's one credential locator resolved by the host at call time.

| Target | Build artifact | Verified by | Realizer | Status |
|---|---|---|---|---|
| GHCR (`ghcr.io/<owner>/hobo/*`) | each built image, `ARTIFACT_KIND_OCI_IMAGE`, the root digest of its exported OCI layout, at its GHCR coordinate | every blob in the HoBo artifact store (`ecosystem: store`); a reused published tag by registry lookup | `@hobo/cloud-oci-registry`, `GITHUB_TOKEN`, byte transport | **realized**: config and layers uploaded (or mounted from the toolchain repository), manifest PUT by digest with its exact bytes, release tag, digest and tag observed (I5); no `docker push`. Stable observes only (pull scope) |
| GitHub Pages (`gh-pages`) | the `hobo.static-site-tree/v1` index (`ARTIFACT_KIND_STATIC_ASSETS`) plus file blobs | digests in the HoBo artifact store; git tree id computed locally | `@hobo/cloud-github` (branch mode), `GITHUB_TOKEN` | **realized**: Git Data API blobs (looked up before upload, never re-posted), tree, commit `deploy: <sha>`, compare-and-swap ref move; replaces the gh-pages push action. Limits: history grows one commit per deploy; a change of more than about 75 files can hit GitHub's 80-per-minute content-creation limit ([release-channels.md](../../apps/cli/CD.md#hobo-releases-through-hobo-cd)) |
| npm (`@hobo-labs/*`) | each tarball, `ARTIFACT_KIND_PACKAGE`, and its Sigstore bundle `<package>@<version>.sigstore` | digests in the HoBo artifact store; the bundle bound to the tarball's sha512 | `@hobo/cloud-npm`, npm trusted publishing (`github-actions://npm-oidc`); stable anonymous | **realized offline, not yet run live**: keyless provenance signed in the release job (`@hobo/cd-core/provenance`), version published with the bundle attached, dist-tag set, both observed; no `npm publish`. Publication is switched off in `scripts/release/npm-publication.json`. Every refusal blocks |
| Runner controller (`runner-controller-releases` branch) | `<sha256>.mjs` and its index, with a Sigstore bundle over both | the bundle verified before publication, then both files read back without a credential | none: [`runner-controller-release.mts`](../../scripts/release/runner-controller-release.mts) pushes with `GITHUB_TOKEN` | **proven offline, not yet run live**. Publication is switched off in `scripts/release/runner-controller-publication.json`. See [Runner controller releases](../release/pipelines.md#runner-controller-releases) |

Offline proof: `scripts/test/release-build-realize.test.ts` runs the built
composition with the release topology against the providers' recorded
registry and GitHub worlds (and the built binary with `hobo cd camp list --yard`
for topology and `hobo cd pipeline apply`). No live lane runs here; the providers' opt-in live
lanes are the live evidence. Unverified live: GHCR's token endpoint with the
non-secret user name the Camp declares (`hobo-release`) and the workflow
token.

## Traffic-routing staging cutover lane (`pnpm run staging:cutover`)

The staging demo drives the Station control loop and progressive cutover at
one stable checkout URL. One run sends a request each second while the budget
moves traffic from the first host to the second, then lowers the cap and
refuses requests before they are sent. It ends by restoring the first route.
Prices and the budget are synthetic, and billed costs stay unknown.

Run `pnpm staging:cutover --probes-per-step=41` for a loopback rehearsal of
more than 120 requests. Add `--fail-canary` to inject a failed readiness
observation at 50% and verify that traffic returns to the first host within
60 seconds. Use `--deny-recovery` instead to refuse that recovery and verify
that it stays pending with no further route write, also after a restart. Both
flags require the loopback provider.

| Lane | Binding | Gate | Status |
|---|---|---|---|
| `--provider=simple` | Two loopback checkout handlers behind a routing proxy | none | **Green**, local evidence only |
| `--provider=cloudflare` | One proxied load balancer with an AWS pool and a Worker pool | `--live`, `--checkout-state`, `--allowance-usd`, `owner://CLOUDFLARE_API_TOKEN` and the settings in the [operator guide](../../scripts/ops/README.md#shift-live-checkout-traffic) | Built, tested with fake transports. **Not run live** |
| `--provider=vercel` | None | none | **Blocked**, exits 2. A rolling release reports `partial` until it completes, so it cannot hold the single-host route a run starts from and returns to |

A missing gate stops the run with exit 2 before the route changes. The run
passes only when every check in its evidence passes, including zero failed
requests. The result describes the requests in that run and is not an uptime
guarantee. The evidence format and exit codes are in the operator guide.

## Managed PostgreSQL lanes

`apps/cli/test/live-managed-postgres.test.ts` creates one database per product,
checks it against the PostgreSQL profile and deletes it, whether or not a check
passes. This is separate from the engine conformance kit above.

| Product | Provisioning path | Gate |
|---|---|---|
| Neon | [`POST /projects`](https://neon.com/docs/reference/api/projects/create-project), then the direct host | `owner://NEON_API_KEY`, `HOBO_NEON_LIVE_ORG_ID`, `HOBO_NEON_LIVE_REGION` |
| Prisma Postgres | [`POST /v1/projects`](https://api.prisma.io/v1/doc), then the direct endpoint | `owner://PRISMA_SERVICE_TOKEN`, `HOBO_PRISMA_LIVE_REGION` |
| Cloud SQL for PostgreSQL | The `gcp.cloud-sql-postgres/v1` resolver, then the [Admin API](https://docs.cloud.google.com/sql/docs/postgres/admin-api/rest/v1/instances) for network access and a user | `owner://GOOGLE_OAUTH_ACCESS_TOKEN`, `HOBO_CLOUD_SQL_LIVE_PROJECT_ID`, `HOBO_CLOUD_SQL_LIVE_REGION`, `HOBO_CLOUD_SQL_LIVE_TIER`, `HOBO_CLOUD_SQL_LIVE_CLIENT_CIDR` |

The vendor pages were read on 2026-12-23. The Neon and Prisma lanes call the
vendor's management API directly, because the resolver for
`neon.managed-postgres/v1` has no delete and `prisma.claimable-postgres/v1`
relies on the vendor's expiry timer. They do not exercise those two products'
drivers. The Cloud SQL lane asks for `POSTGRES_15`: later versions default to
the [Enterprise Plus edition](https://docs.cloud.google.com/sql/docs/postgres/editions-intro),
and the resolver cannot choose an edition.

The profile check covers verified TLS, refusal of a wrong password, a writable
primary, constraints, rollback, durability across sessions and `LISTEN`/`NOTIFY`.
Each product writes a receipt to `.hobo/managed-postgres/<product>.json` with the
server version, each result and what cleanup left behind. It holds no token,
hostname or project identifier. A run is clean only when the provider confirms that
nothing with the run's name remains; a refused deletion is retried for up to 30
minutes. Neon keeps a deleted project
[recoverable for 7 days](https://neon.com/docs/reference/api/projects/delete-project).

Run one product with
`pnpm --filter @hobo/cli test:live live-managed-postgres -t Prisma`. These runs cost
money. The lane prints the resource name (`hobo-live-pg-*`) first, so a killed
run can be cleaned up by hand. Mint the Google token just before the run, because
one token has to outlast both creation and deletion. `managed-postgres-lane.test.ts` covers
provisioning, interrupted creation and cleanup offline. **No archived run yet.**

## Cloud apply and destroy lanes

`apps/cli/test/live-clouds.test.ts` creates one real resource per cloud through that
provider's `ResourceResolver`, reads it back until it is ready, applies it again (which
must change nothing) and destroys it. For Cloud Run this confirms the provider operation
and its terminal condition. The sample image does not attest to a specific application
artifact. No run on a real account is recorded yet. The owner
runs each one:

| Cloud | Resource | Owner store entries | Command (`pnpm --filter @hobo/cli test:live live-clouds` after these settings) |
|---|---|---|---|
| AWS | S3 bucket | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | `HOBO_AWS_LIVE_MAX_USD=0.05 HOBO_AWS_LIVE_REGION=eu-west-1` |
| Google Cloud | Cloud Run service, at most one instance | `GOOGLE_OAUTH_ACCESS_TOKEN` | `HOBO_GCP_LIVE_MAX_USD=0.50 HOBO_GCP_LIVE_PROJECT_ID=<project> HOBO_GCP_LIVE_REGION=europe-west1` |
| Azure | Serverless Cosmos DB account in an existing resource group | `AZURE_ACCESS_TOKEN` | `HOBO_AZURE_LIVE_MAX_USD=0.50 HOBO_AZURE_LIVE_SUBSCRIPTION_ID=<subscription> HOBO_AZURE_LIVE_RESOURCE_GROUP=<group> HOBO_AZURE_LIVE_LOCATION=westeurope` |
| DigitalOcean | Droplet | `DIGITALOCEAN_TOKEN` | `HOBO_DIGITALOCEAN_LIVE_MAX_USD=0.05 HOBO_DIGITALOCEAN_LIVE_REGION=fra1 HOBO_DIGITALOCEAN_LIVE_SIZE=s-1vcpu-512mb-10gb` |
| Hetzner | Cloud server with a public IPv4 address | `HCLOUD_TOKEN` | `HOBO_HETZNER_LIVE_MAX_EUR=0.05 HOBO_HETZNER_LIVE_LOCATION=fsn1 HOBO_HETZNER_LIVE_SERVER_TYPE=<type>` |
| Hostinger | Website in a hosting plan the account already owns | `HOSTINGER_API_TOKEN` | `HOBO_HOSTINGER_LIVE_MAX_USD=0 HOBO_HOSTINGER_LIVE_ORDER_ID=<order> HOBO_HOSTINGER_LIVE_DOMAIN=<domain without a site>` (not a subdomain of a site you have: Hostinger cannot delete those) |

A cloud runs only when all its settings are present and an owner's store session is
established. Otherwise its lane is skipped and calls nothing. Set one cloud's settings per command to run that cloud alone.

**Spending limit.** The `MAX` setting is the opt-in and the limit. Before it creates
anything the lane works out a cost ceiling for two hours, and it stops if that is over
the limit. DigitalOcean, Hetzner, AWS and Azure prices are read from the provider at that
moment; the Cloud Run price is written in `apps/cli/test/support/cloud-apply-providers.ts` with its
source and date, and counted twice because some regions cost more. The Hostinger website
adds no charge to the plan. The limit covers what the lane creates. It is not a cap the
provider enforces.

**Cleanup.** The lane destroys the resource after success, failure or a lost answer, and
retries for up to 30 minutes until it reads the resource as absent. It stops before
creating if the name or domain is already taken, and touches nothing when the provider
refused the create. After a lost answer it looks for the resource for five minutes, except
on Hostinger, where a site found then could be someone else's and is left alone.
After a confirmed create the Hostinger lane checks the order and hosting account on
each site read. If either changes, it leaves the site alone for manual review. The
resource name is printed at the start. Check the account yourself if `cleanup` in the
receipt says `remaining: 1` or the process was killed, because a resource left behind keeps
costing money.

Each run writes `.hobo/clouds/<cloud>.json`: the product, the run id, the limit, the
quoted ceiling, what was applied, read back and applied again, and the cleanup result. It
holds no credential, account id or resource address. The Google and Azure access tokens
expire, usually after about an hour, so store a fresh one just before the run.
`cloud-apply-lane.test.ts` covers the six lanes against stand-in APIs.

## Cloudflare restart gate

`apps/cli/test/live-cloudflare-restart.test.ts` proves that one governed Cloudflare deployment survives a
Yard restart. A policy pack allows only the run's own private Worker. The Yard then deploys that Worker,
closes and reopens on the same SQLite journal, and has to report the same Worker, artifact digest and
Cloudflare version without writing to Cloudflare again. The lane compares that with what Cloudflare
serves, tears the Worker down from the journal and confirms it is gone.

| Lane | Gate | Status |
|---|---|---|
| Governed Worker deployment across a Yard restart | `owner://CLOUDFLARE_API_TOKEN` in the owner's store session, `HOBO_CLOUDFLARE_RESTART_LIVE_ACCOUNT_ID` | **Not yet run.** Covered offline against a fake Cloudflare account by `cloudflare-restart-gate.test.ts` |

Run it with `pnpm --filter @hobo/cli test:live live-cloudflare-restart`. The token needs Workers Scripts
write access to that account. Unlike the lanes that skip, this one **fails** when the account or the token is
missing, so a bare `test:live` fails too until both are there.

Each run writes `.hobo/cloudflare-restart/<run>.json` with the policy decision, the deployment before and
after the restart, the Cloudflare readback and the cleanup result. It holds no token or account ID. The
lane prints the Worker name (`hobo-live-gate-*`) first, so a killed run can be cleaned up by hand, and
keeps its journal when it could not confirm the deletion.

## HoBo.CD live lanes

HoBo.CD has five credential- or availability-gated lanes. Each must skip with a visible reason when
its environment is absent. Status is recorded here only when a lane has run.

| Lane | Gate | Status |
|---|---|---|
| `@hobo/cd-kube-fleet` OCM and Karmada realizers against hubs in `kind` (`test/kind-lane.test.ts`) | `HOBO_KIND_OCM_*`, `HOBO_KIND_KARMADA_*` | Lane exists; skips naming the missing variable. No archived run yet |
| Vercel delivery through a reconciler | Vercel credentials | Required by R16; not yet recorded |
| Cloudflare delivery through a reconciler | Cloudflare credentials | Required by R16; not yet recorded |
| GitOps publisher to Argo CD (`@hobo/cd-gitops`, composed by `hobo serve cd`) | A Git repository with HoBo's GitHub App, and an Argo CD instance | **Run on a local cluster, not in production**: on 2026-12-23 the built `hobo` published through GitLab CE 19.7.0 to Argo CD v3.0.6 on k3s v1.31.5. Commit `c271f5ed`, the revision Argo CD reported Synced and Healthy, and the CONVERGED Camp's `outputsHash` were the same. The run also covered a refused Git token, a refused Argo CD token, Argo CD stopped, a change made in the cluster, a commit reverted in Git, an invalid manifest, a manual rollback, an automatic rollback and removing a Camp. GitHub with HoBo's App, Flux and 1Password were not part of it. `apps/cli/test/cd-gitops-camps.test.ts` covers the GitHub path over hand-written pacts. No production observation yet; the steps are in [CD.md](../../apps/cli/CD.md#observe-one-production-delivery) |
| Prometheus-backed verification | A Prometheus HTTP API endpoint | Required by R16; not yet recorded |

### Native service supervisors

`apps/cli/test/live-machine-supervisor.test.ts` delivers three releases to a
disposable service through the machine installer and the host's own supervisor.
It covers installation, promotion, restart, revoked approvals, operator
rollback and recovery from a failed health probe. It needs no credentials or
enrollment, and it removes the service and its files afterwards. Without a
usable supervisor the lane fails, because a skipped run proves nothing.
`test:live` leaves it out, since it creates a service on the host. Run it
from a checkout after `pnpm install` and `pnpm run build -- --filter @hobo/cli`:

```sh
pnpm --filter @hobo/cli exec vitest run --config vitest.native.config.ts
```

| Host | Session it needs | Recorded native run |
|---|---|---|
| Linux | A systemd user manager (`systemctl --user` answers) | 2026-12-23, systemd 255 in a private mount namespace, Node.js 22 and 24 |
| macOS | A terminal in the logged-in user's GUI session, without `sudo` | None. Not yet supported |
| Windows | An elevated terminal, to create and delete one service | None. Not yet supported |

In a Linux container that runs as root without systemd, prefix the command with
`bash apps/cli/test/support/systemd-user-manager.sh`. It starts a systemd user
manager in its own mount namespace and stops it when the command ends.

[`native-supervisor.yml`](../../.github/workflows/native-supervisor.yml) runs
the Linux check every day on a GitHub-hosted machine. No lane covers macOS or
Windows.

## Traffic-routing geography and latency lane

`apps/cli/test/live-cloudflare-steering.test.ts` checks that Cloudflare sends
this machine to the origin a geography or latency rule names. It creates two
monitors, three pools and four DNS-only load balancers on hostnames of its own,
and deletes them whether or not a scenario passes.

| Scenario | Rule | Passes when |
|---|---|---|
| `geography` | This area to origin A, every other region to B | A answers |
| `geography-swapped` | The same with A and B exchanged | B answers |
| `geography-failover` | This area to a pool that always fails its health check, then A | A answers |
| `latency` | The farther origin listed first | The origin with the lower measured round trip answers |

It needs an account with Cloudflare's paid Traffic Steering, and:

| Gate | Value |
|---|---|
| `owner://CLOUDFLARE_API_TOKEN` | Token with load balancer, pool and monitor edit permission |
| `HOBO_CLOUDFLARE_LIVE_ACCOUNT_ID`, `HOBO_CLOUDFLARE_LIVE_ZONE_ID`, `HOBO_CLOUDFLARE_LIVE_ZONE_NAME` | The account and a zone for the temporary hostnames |
| `HOBO_CLOUDFLARE_LIVE_ORIGIN_A`, `HOBO_CLOUDFLARE_LIVE_ORIGIN_B` | Hostnames or addresses in two regions. Each answers `GET /` on port 80 for any host with status 200 and its own fixed body |
| `HOBO_CLOUDFLARE_LIVE_AREA` | Where this machine's DNS resolver is: a routing region such as `western-europe`, or a country code |
| `HOBO_CLOUDFLARE_LIVE_CHECK_REGIONS` | Optional. Comma-separated Cloudflare health-check regions; `ALL_REGIONS` by default, which needs an Enterprise plan |
| `HOBO_CLOUDFLARE_LIVE_EVIDENCE` | Optional. Evidence file; `.hobo/cloudflare-steering/evidence.json` under `apps/cli` by default |

Run it alone with `pnpm --filter @hobo/cli test:live live-cloudflare-steering`.
A run takes up to 25 minutes. It prints the name prefix of its Cloudflare
resources first, so an interrupted run can be cleaned up by hand. The evidence
records origins as `a` and `b`, with no token, hostname or resource id. No
archived run yet.

## Credential delivery (who holds the token)

| Source | Providers | Status |
|---|---|---|
| Owner store session (`owner://VERCEL_TOKEN`, read through HoBo MCP's `choose_secret_store` session) | Vercel | Default; HoBo reads the token from the owner's store and never from the process environment. A plain `VERCEL_TOKEN` or `CLOUDFLARE_API_TOKEN` in the environment is dropped before composition (`deployEnvironment`); only an OpenSesame `osr_` surrogate is kept |
| `@hobo/secrets-opensesame` — run under `opensesame dev --agent run`, hold an `osr_` surrogate | **Vercel** | **Real-lane verified, locally**: `test:real` against the real `opensesame`, the plugin's test build and a recording TLS upstream (needs `HOBO_OPENSESAME_KIT`, fails rather than skips; no public test-build asset). The composed `hobo` uses it with `HOBO_MCP_HANDSHAKE=opensesame` (relaunches itself under OpenSesame; refuses a placeholder with `OPENSESAME_PLACEHOLDERS_ONLY`), shown against the stand-in binary, and against the real `opensesame` without the plugin (placeholder refused, SIGTERM 143); surrogate delivery from the composed `hobo` not yet run |
| Owner store session: `owner://<NAME>` through a `@hobo/cd-core` `CredentialResolver` | Azure DevOps live pipeline verification (`@hobo/ci-ado`, target `credentialRef`) | **Built, not run live**: offline against the Pact broker with an injected resolver; no environment fallback, and the `hobo-ci-ado live` binary refuses without an injected resolver. A live run needs the owner session |
| `@hobo/secrets-opensesame` — `createOpenSesameAwsCredentialResolver`, passed as `awsResolverRegistry`'s `resolveCredential` | AWS | **Built, not run live**: OpenSesame's `opensesame-credential-process` helper supplies a short-lived STS session, reused until five minutes before it expires, and `@hobo/cloud-aws` signs with it and sends its session token, shown with a fake helper against the DynamoDB pact and, in the `aws-emulator` CI lane, with an `AssumeRole` session from the [official AWS Emulator](../../tools/service-emulators/README.md). The `hobo` CLI does not select it. A live run needs an OpenSesame daemon with an AWS connection bound to an STS role. A surrogate binding for AWS is still refused (`provider_not_brokered`), because SigV4 signs in process |

A proxied run whose plugin is missing or off exits 0 with a placeholder; the adapter reports that as `placeholders_only`, never as a pass.
Verified means the adapter against the real OpenSesame binary on Linux — not against `api.vercel.com`.

### Environment credential read exceptions

`anti-slop-hobo/no-environment-credential` checks every TypeScript and JavaScript file in the tree. `oxlint.config.ts` turns it off for these exact files and no others:

| File | Why | Target |
|---|---|---|
| `examples/ci-runner-balancing/src/bin/host-runner.ts` | Matrix exception: the host runner reads its registration token from the process environment | A GitHub App installation token minted on the box |
| `examples/ci-runner-balancing/src/bin/rebalance.ts` | Matrix exception: the rebalancer reads its admin token from the process environment | A GitHub App installation token minted on the box |
| `packages/internal/providers/secrets/opensesame/test/fixtures/fake-opensesame.mts` | Test fake: it reports whether the store password reached the child, which is the behaviour under test | Stays a test fake |
| `packages/internal/providers/secrets/opensesame/test/real/child-fetch.mts` | Test fake: it sends the `osr_` surrogate the child receives to the recording upstream | Stays a test fake |

`packages/internal/manifest/provider/src/generate.ts` needs no exception: its environment reads are generated output inside a template string, which the rule does not parse as code.

## Operator takeaway

1. **Offline dogfood:** hello-bindle + self-host-yard + self-host-station — no cloud account.  
2. **First live cloud:** credential-gated CF/Vercel / Pulumi live flags — still not “unedited Bindle on N clouds.”  
3. **S4 multi-cloud GA:** blocked on H-E5 + H-V1 CI + dogfood residuals.

## Maintenance

Update this matrix when a provider graduates from IR-only to default-offline-safe live apply with tests. Do not mark live without a fail-closed no-credential test and a credentialed lane doc.
