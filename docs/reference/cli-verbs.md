---
type: Reference
title: "HoBo CLI verbs"
description: "The canonical first-level `hobo` verbs and the retired or rejected commands that `docs:cli-lint` enforces."
tags: [hobo, cli]
---

# HoBo CLI verbs

From the installed repository root, run `pnpm hobo --help` to check the
[`@hobo/cli`](../../apps/cli/package.json) workspace CLI. Use `pnpm hobo <verb>`
for the commands below. **Do not run `npx hobo`.** It selects another
project’s npm package.

`hobo <verb> --help` prints the verb’s usage lines, its summary and runnable
examples. Required arguments appear as `<name>` and optional ones as `[name]`.

The first-level verbs of the `hobo` binary. `npm run docs:cli-lint` reads both
tables: fenced command examples may use only canonical verbs, and package
summaries may not list a retired or rejected one.

An option that takes a value accepts both `--name value` and `--name=value`
(`hobo dev --port=8080`). An empty inline value is refused, and so is an
inline value on a switch such as `--once=true`.

## Canonical CLI Verbs

`test/cli-docs.test.ts` runs every `hobo` command written in tracked guides, package
sources and CI YAML through the real parser. It fails with the file, command and
option when the parser would refuse one. `ci`, `cd` and `fleet` parse their own
arguments, so `apps/cli/test/suggested-options.test.ts` checks those.

### Execution labels

A successful `plan`, `up`, `down` or `dev` ends with `Execution:` and a label,
and `--json` returns the same record in `data.execution`. `Local emulator` is
HoBo's own worker on this computer. `Runs on this computer` is your approved
containers. `Live, not verified` used a cloud target or remote broker that has
no recorded test. `Not known` is never a sign that something works. `plan` and
`--what-if` print `Preview only, nothing changed.` first. The status page
[lists every label](https://hobo-labs.github.io/HoBo/guide/status/#how-hobo-labels-a-run).

### Verbs

| Verb | Role | Semantics | Implementation issues |
|---|---|---|---|
| `up` | lifecycle | Build, plan, gate, provision and deploy the project Bindle. HoBo prepares local hosting automatically when needed. Use `--home <path>` to select the HoBo home and `hobo doctor` to check readiness. Approved local containers need no hosted sign-in when no other target is selected ([conditions](../../apps/cli/README.md#local-containers-without-a-hosted-sign-in)). They are refused with `HOBO_LOCAL_DESTINATION_BLOCKED` and one next step when the host is not ready. Desired State Reconciliation makes re-runs idempotent and applies changed declarations as upserts. `--what-if` (aliases `--dry-run`, `--preview`) previews changes without applying them. `--mode incremental` (default) keeps undeclared resources and `--mode complete` prunes them. `--camp`, `--to` and `--rollback` select a target or revision. `--broker` or `--broker-uri` target a remote broker through discovery. `--anonymous` or `--temporary` request an ephemeral deploy when discovery advertises support. `--rotate-access` replaces the sign-in credential of an approved local container Bindle, restarts it and keeps its other credentials and data. It always needs the hosted sign-in. HoBo uses the local embedded broker unless a flag, environment setting or profile selects another broker. A deployment another account owns is refused with `HOBO_UP_DENIED`. The output names [where it ran](#execution-labels). | HOBO-130, HOBO-164, HOBO-198, HOBO-203, HOBO-208, HOBO-213, HOBO-219, HOBO-224, HOBO-910, ADR-0131 |
| `down` | lifecycle | Tear down what `up` realized, in reverse dependency order. `--what-if` (aliases `--dry-run`, `--preview`) lists what would be destroyed. Each resource that can hold data needs `--recovery <resource>=backup:<reference>`, `rollback:<reference>` or `waiver:<reason>`; without it nothing is destroyed. A later `up` re-creates it. Local container volumes are kept and listed as `created` or `adopted`. `--delete` also removes the volumes HoBo created for approved local containers, after the owner confirms the exact list in their own terminal. It reports what stays, who holds it and what it costs. A [rented dedicated server](../../apps/cli/README.md#renting-one-dedicated-server) is the exception: it takes no `--recovery`, only `down --delete` removes it with its data after the same confirmation, and `up` then needs a new offer. Local containers that no longer match their approval are refused with `HOBO_LOCAL_CONTAINERS_QUARANTINED` and the commands that recover them. The sign-in conditions for approved local containers match `up`. A deployment another account owns is answered as if it does not exist. The output names [where it ran](#execution-labels). | HOBO-132 |
| `dev` | local loop | Run against `runtime-local` with hot reload, replay, codegen-in-watch, and honest fidelity labels. Every workload lane participates: wasm components in any supported language recompile in-watch and OCI-fallback services restart-on-change per the dev-loop matrix. The output names [where it ran](#execution-labels). | HOBO-122, HOBO-190, HOBO-198, HOBO-392, HOBO-612 |
| `new` | local loop | Scaffold a runnable SDK program. | HOBO-118, HOBO-198 |
| `login` | identity | Obtain a dev SVID through OIDC; never paste provider keys. Optional `--broker` / `--broker-uri` associates a default remote broker on the HOBO_HOME profile (identity plane; not placement). | HOBO-136, HOBO-184 |
| `connection` | identity | Manage durable Station-owned Connections (create/authorize/list/get/revoke/rotate). Scoped by `--station` / profile.defaultStation. | HOBO-connection, ADR-0131 |
| `identity` | identity | Observe identity migration (status/inspect), or manage auth.md agent registration, claim, scoped token exchange, rotation and revocation (`agent discover/register/status/claim/poll/token/rotate/revoke`). Agent identity, human login and infrastructure ownership remain separate. | ADR-0132 |
| `trails` | read-only | Observe continuous migration Trails (`status`, `plan`, `inspect`). App-owned recipes; identity continuous stays zero Bindle config (`identity.continuous` compose). | ADR-0134 |
| `access` | identity | Request elevated or cross-env access / break-glass (short-lived capability; audited). | ADR-0133 |
| `feature` | delivery | OpenFeature flags, canary, and experiment observe (`list`, `eval`, `set`, `kill`, `canary`, `experiment`). Sole app evaluation API is OpenFeature; no vendor SDKs. | ADR-0044, ADR-0083 |
| `ci` | delivery | Connect a GitHub repository to isolated CI (`enable`, `connect` alias), inspect its connection (`status`), and manage Actions runs (`list`/`ls`, `inspect`, `logs`, `grep`, `rerun`). Works without a Bindle. **Lifecycle family:** `ci up` / `ci down` / `ci plan` converge the CI project through the same engine as `up`/`down`/`plan`. `deploy` is the legacy single-relay path: it deploys the hosted relay's own Bindle to Vercel from a git ref (preview by default, `--dry-run` sends nothing). [Setup and Vercel parity](../../apps/cli/CI.md). | ADR-0071, ADR-0083 |
| `cd` | delivery | HoBo.CD continuous delivery. `cd status` shows the build each environment runs and how builds move through the pipelines (promotions in flight, held or awaiting approval, and builds ready to promote); narrow it with `--camp` or `--pipeline`. `cd build` records, lists, shows and yanks builds; `cd build bypass` lets one build skip the earlier stages for one environment until it expires. It does not report the app in the working directory: `hobo status` does. Other subcommands: Builds (`build record/list/show/yank/approve`), sources (`source define/list/poll`), pipelines (`pipeline apply/show/list`, including `--file hobo.delivery.ts`), windows (`window define/list/override`), promotion (`promote`, `approve`, `reject`, `abort`, `logs`, `rollback`, `reconcile`, `preview`, `verify show/rerun/stop`, `metrics`), agents (`agent token/enroll/approve-key/accept/run/revoke`), publishers, fleet (`campset`, `camp`, `placement`, `scores report`, `fanout`, `failover`, `rebalance`) and `compliance show`. `--simulate` is the only fixture path and labels every result. Secret-free status; no ambient credentials; agent principals propose by default. **Lifecycle family** for the CD project itself: `cd up`, `cd down` and `cd plan` converge it through the same engine as `up`/`down`/`plan`. Reference: `apps/cli/CD.md`. | ADR-0083, ADR-0008, ADR-0182 |
| `fleet` | control plane | HoBo Fleet: sign a person in to the fleet authority (`login`, `logout`), enroll this device (`enroll --token-file`, `--oidc` or `--fleet`), run the agent (`run`, `service install/uninstall/status`), and read or manage fleets, members, tokens, sessions (`connect`, `cp`), submitted work (`submit`, `work show/logs`), the audit chain (`audit verify/export`) and operator tasks (`ops provision/ceremony/rotate-key/backup/restore`). Works without a Bindle. Reference: [`@hobo/fleet-core`](../../packages/internal/fleet/core/README.md). | ADR-0181 |
| `incident` | delivery | CD failure disposition (`status` lists failed, rolled-back and rejected promotions and open failovers; `open` rolls the Camp back through the HoBo.CD gate, then A2H or sandboxed self-heal). Default A2H; self-heal only in ADR-0076 lane; an agent principal's rollback is a proposal. | ADR-0082, ADR-0094, ADR-0076, ADR-0182 |
| `claim` | identity | Bind an anonymous deployment to an account while preserving state and URL. Local: event-store rebind, refused with `HOBO_CLAIM_DENIED` for an account that does not own the deployment. A claim for another account changes nothing until that account signs in and accepts it by running `hobo claim` for itself. From then on only the new owner can use the deployment. Until then the account that was signed in when it made the claim can correct it; a claim made while signed out can only be accepted. Local containers started while signed out belong to the Linux account that started them, which can claim them only for the hosted account it is signed in as (`HOBO_CLAIM_SIGN_IN_REQUIRED`, `HOBO_CLAIM_APPROVAL_REQUIRED`). Remote: `hobo claim <account> --broker <uri>` with `--token-file <path>` or `--token-file -` reads the claim token from a file or from standard input up to end of input (`readSecretSource`), never the command line, and exchanges it without re-provision. Provider ownership is a separate ceremony: `status` lists every claim item with its own deadline and outstanding obligations, `open <item>` redeems that item's one-time action, and `finalize <item>` verifies ownership and discharges obligations before the item may complete. | HOBO-136, HOBO-164, ADR-0151 |
| `recipes` | read-only | List and inspect deployment recipes (`list`, `show <recipe-id>`): Yards, placements, bootstrap classes, claim terms, and required consents, before any provider login. | ADR-0151 |
| `offer` | identity | Compile the signed `DeploymentOffer` a human consents to before any effectful provider call: providers, realization, claim count and earliest deadline, custody, disclosures, sponsored cost cap, and portability. `offer <recipe-id>` contacts no provider and records nothing about the project. `accept` and `decline` take the offer's `--at` and `--digest`. They compile it again, refuse changed terms, and record the owner's signed decision; `accept` also needs every required consent in `--consent`. `withdraw` ends the requirement and `status` shows the current digest and decision. | ADR-0151, HOBO-924 |
| `plan` | read-only | Dry-run the `up` decision: DeploymentPlan, Matching choices, cost, and warnings as an approvable diff. With a `hobo.costs.json` cost book in the project, it also shows hosting, credit and its expiry, storage kept after a stop, and model cost as separate amounts. With a `hobo.billing.json` record, it compares the bills with the approved quote and gives one renewal warning. A plan changes nothing and says so. | HOBO-125, HOBO-203, HOBO-208 |
| `verify` | read-only | Optional preflight for the unified Gatekeeper decision. `up` still runs the same gate automatically before mutation. | HOBO-146, HOBO-227 |
| `can-deploy` | read-only | Compatibility-matrix diagnostic for producer/consumer skew; an input to `verify` and `up`. | HOBO-123, HOBO-146 |
| `status` | read-only | Show whether the app in this project is deployed and what is running: its local deployment and address, and the resources its Yard deployment holds. It fails with the next command when local containers are [quarantined, unhealthy or without their worker](../../apps/cli/README.md#approved-local-container-bindles). For builds moving between environments, use `cd status`. | ADR-0182 |
| `inspect` | read-only | Render projections and time-travel views such as `run`, `deploy`, and `topology`. A deployment another account owns is answered as if it does not exist. | HOBO-140, HOBO-216 |
| `logs` | read-only | Live-tail logs and streams through the Camp runtime Streamer. | HOBO-143, HOBO-216 |
| `doctor` | diagnostics | Check local hosting readiness and the selected deployment target. Use the same `--home <path>` as `hobo up` to inspect that installation. For approved local containers it reports the host inventory and which resources `hobo up` would create, reuse, adopt or refuse. Report environment, credential, connectivity and portability hazards, toolchain drift against `mise.toml` and `package.json` pins, and findings from `mise doctor` and `pnpm doctor`. | HOBO-147, HOBO-184, HOBO-190, ADR-0131 |
| `messaging` | diagnostics | Inspect messaging capability + delivery-guarantee readiness (Kafka/Redpanda, optional Dapr Camp runtime); pure readiness section also surfaces in `hobo doctor`. | ADR-0138 |
| `codegen` | authoring | Regenerate checked-in `_generated/`; `--check` fails on drift. | HOBO-152 |
| `build` | authoring | Compile services to wasm components with an OCI fallback; fails on generated drift. | HOBO-156 |
| `collect` | authoring | Run resource collection and print the provider-agnostic manifest IR. | HOBO-160 |
| `stub` | authoring | Run with a contract-backed stub behind a WIT port while implementation is generated or deferred. | HOBO-160, HOBO-392 |
| `drift` | diagnostics | Report drift and route governed remediation through proposals or gated `up` convergence. | HOBO-216, HOBO-369 |
| `add` | distribution | Install a provider/listing as available to deterministic selection after signature, provenance, and conformance checks. | HOBO-362, HOBO-365 |
| `registry` | distribution | Registry administration subcommands, including signed offline bundle import for air-gapped Yards. `hobo registry add <manifest>` registers a provider described by a [provider manifest](../../packages/internal/manifest/provider/README.md) data file: held on the first run, approved for matching on the second. When the manifest records reviewed vendor `terms`, each run that writes to the registry prints the terms URL and review date and returns them as `data.terms`. | HOBO-350, HOBO-383 |
| `import` | migration | Adopt an existing estate in place as adopted/external resources; never destroy/recreate on import. `import inspect` reviews a checkout, a Compose JSON export (`file=<path>`) or a normalized Railway or Vercel inventory (`source=railway`, `source=vercel`) without running or changing anything. It lists each resource once with a disposition, and `plan.blockers` gives an instruction for every unresolved reference. The plan also gives a dependency order, steps for the source (add `source=coolify` or `source=dokploy` for a Compose export from those platforms) and downtime assumptions. A dependency loop is refused. This is an export-based assessment, not a connected automated migration. Values of settings are never shown. Reference: [Review an existing app before importing](../../apps/cli/README.md#review-an-existing-app-before-importing). | HOBO-225, HOBO-369 |
| `generate` | generation | Request the provider-generation loop for a backend/capability; certification still passes through conformance and Registry. | HOBO-207, HOBO-348 |
| `sandbox` | test loop | Run a system-under-test in an isolated lane with out-of-scope boundaries served from contracts. | HOBO-190, HOBO-392 |
| `test` | test loop | Alias for the contract-backed sandbox test lane; not a replacement for project test runners. | HOBO-190, HOBO-392 |

| `attest` | governance | `hobo attest netlify` runs the live Netlify test with the owner at the terminal and publishes signed provider evidence. Produce signed OCSF, control, or model-card evidence exports from replayable audit facts for external GRC tools. A signed OCSF batch verifies against the issuer JWKS only through the kid- and RS256-bound `verifyJws` port in `@hobo/fleet-core/keys`. | HOBO-175, HOBO-196, HOBO-282 |
| `erase` | governance | Request crypto-shred erasure and projection rebuild for a data subject without rewriting historical events. | HOBO-295 |
| `broker` | governance | The broker (the Conductor) on the CLI. Requires Station context when available (profile / `HOBO_STATION` / `--station`); receipts pin `stationId` + `railHash`. `broker config [--init]` scaffolds/validates `hobo.broker.json` (importable as a Rail under a Station); `broker up [--config --request]` assembles the Conductor against Station + active Rail + local-host catalog when no cloud config; `broker resolve --policies --request` runs one resolution; `broker matrix` prints the closed rejection-code catalog. App lifecycle stays `up`/`down`. | HOBO-521, HOBO-525, HOBO-528, HOBO-529 |
| `serve` | control plane (local) | **Local control-plane HTTP+SSE** for Station management (`hobo serve control`). Same management surface as station/connection verbs; default `127.0.0.1:8790`. While it runs it also expires due trials and cleans up their unclaimed resources, reporting each result. From an approved local container project it also shows the owner that deployment at `/operations`, with alerts, a support report, and pause, restart, resume and retry. A Bindle that exports `localInstallation` can be installed from that page. `hobo serve hosting` checks CI plans and meters CI usage over HTTPS. It also records hourly storage usage. `hobo serve cd` hosts the HoBo.CD service (tick loop, conductor reconciler, `/v1/cd/` read API and agent delivery feed, `/healthz`, `/readyz`; default `127.0.0.1:8791`). `hobo serve console --config <file>` serves the hosted console, where signed-in people manage the organizations and workspaces of their own tenant and see the deployments in them. Both the console and hosting default to `127.0.0.1:8792`. To run both locally, use `hobo serve hosting --port 8793`. | ADR-0150 |
| `station` | control plane (ops/setup) | **Station occupancy setup/ops family — not a lifecycle verb.** `station init` creates a Station under `HOBO_HOME` with a sealed bootstrap Rail and sets `profile.defaultStation` (imports existing `hobo.broker.json` as an approved Rail when present); `station up` / `station down` start/stop occupancy (data retained on down); `station status` projects isolation, active Rail hash, bootstrap-active, Connection counts; `station rails` manages Rails (`list`, `publish`, `approve`, `activate`, `status`). Missing Station fails closed with remediation `hobo station init`. | ADR-0131 |
| `replay` | observability | **Session Replay** (DOM/session reconstruction on every **App Kit**) — subcommands `list`, `get`, `open`, `summarize`, `retention`, `doctor`. Distinct from control-plane event-log replay and auth `session.*`. Local dual fixtures default-on for all App Kits (not only `web`); production flag/sample gated; `HOBO_REPLAY=0` kill switch. MCP parity via CANONICAL_VERBS. | ADR-0137 |
| `derivative` | extensibility | Manage derived HoBo implementations; `derivative upgrade` checks descriptors, runs upcasters, and reruns conformance. | HOBO-36, HOBO-336, HOBO-386 |
| `runbook` | SRE | Execute or replay declarative incident runbooks; write actions still pass through policy obligations. | HOBO-260, HOBO-285 |

## Secret options

An option that carries a secret (a token, password, API key or credential)
never takes the secret itself. `@hobo/cli-shell` declares it with the
`secret` option kind, whose value is a file path or `-` for standard input:
`hobo cd agent enroll --token-file agent.token`, or
`hobo cd agent enroll --token-file -` and paste the token. `hobo claim
--token-file` is the same kind among the verb options. The parser
returns a branded `SecretSource` (constrained in
`packages/internal/core/cli-shell/data-models/secret_source.cue`), the only
value `readSecretSource` reads. Passing the secret itself (`--token <value>`)
is refused without repeating it, because shell history and process listings
keep command lines. Commands that parse their own options declare a secret
option with `secretOption()` and parse its value with `parseSecretSource`.

## Retired or Rejected Commands

| Command | Replacement | Decision |
|---|---|---|
| `deploy` | `up` | Retired. Use `hobo up` to deploy an app. Moving a recorded build between environments is `hobo cd promote`, and every former `deploy` subcommand is under `hobo cd`. |
| `destroy` | `down` | Retired. Teardown is the inverse of `up`. |
| `ship` | `up` | Rejected synonym. Shipping is convergence via `up`; use `cd` for HoBo.CD promotion, observation and rollback. |
| `teardown` | `down` | Retired. Use the same destructive verb everywhere. |
| `rollback` | `up` | Retired as a verb. Use `hobo up --rollback` or `hobo up --to <revision>`. |
| `promote` | `up` | Retired as a verb. Use `hobo up --camp <target> --to <revision>`. |
| `forge` | `build` | Rejected. Build/componentization is `hobo build`. |
| `train` | `up` | Rejected. Training is declared in code and promoted through the same gate. |
| `crew` | `inspect` | Rejected. The Crew is SDK code plus dashboard/MCP surfaces, observed through projections. |
