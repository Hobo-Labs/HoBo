---
layout: ../../layouts/Docs.astro
title: The trail map
description: "Where HoBo actually is on the road: pre-release, what runs today, and the staged journey from local fidelity to multi-cloud."
---

# The trail map

Where is HoBo on the road? Here's the honest itinerary.

| Area | State |
|---|---|
| **Product** | **Pre-release.** Not accepting tenants; `@hobo/*` packages are **not published to npm** yet. |
| **Developer surface** | SDK primitives, the **canonical `hobo` verb set** (source: `packages/internal/core/cli-shell/src/verbs.ts`), and the MCP surface documented here are **contract-pinned**: specified, validated, and stable to learn against. Product binary: `@hobo/cli`; shell/factories: `@hobo/commands`. |
| **Implementation** | Progressing through staged build gates (below). By default `hobo up` runs your app **on your own computer** and creates nothing at a cloud provider. See "What runs today" and ship targets. |
| **This site** | The canonical public developer documentation — for humans and agents. |

Ship targets stay **pre-release**: OSS public docs (this site), local-first developer tooling after a workspace build, hosted beta later. `hobo up` stays on your computer until you choose a cloud target. See [Getting started](/HoBo/guide/getting-started/) and [Architecture](/HoBo/architecture/) for what a visitor can run without a private repo checkout.

## What runs today

- **The TypeScript bindle flow.** After a workspace build of `@hobo/cli` and `@hobo/bindles-hono`, a project whose `src/bindle.ts` default-exports a `bindle()` runs `hobo collect`, `hobo plan`, `hobo up`, `hobo down`, and `hobo dev` on the default **local lane** — no cloud account. `@hobo/*` is not on npm (`npx hobo` is the wrong package). `hobo up` starts a worker that keeps serving the app at a local address until `hobo down`. Each command’s output ends with a [label](#how-hobo-labels-a-run) that says where it ran. Creating cloud resources needs your own account and an explicit cloud target. A half-built tree used to look like “no Bindle”; import errors now surface. `hobo dev` serves the project's own api/web entrypoint handler in-process. `hobo plan` and `hobo up` use the source Bindle on this lane; a cloud Yard deploys a committed `hobo.bindle.json` manifest when present.
- **Durable local EventStore.** The Camp EventStore defaults to a **single-owner SQLite partition** (`@hobo/data-eventstore-sqlite` + `@hobo/runtime-local`): stream-head CAS, actor fencing, positioned catch-up, durable subscription checkpoints, and atomic domain events with staged queue/timer/outbox effects. Browser hosts use `@hobo/runtime-browser` with OPFS when available (fail-closed when durable is required but OPFS is not).
- **Contract effects + visible resiliency.** `@hobo/contracts` BoundaryContracts may declare **EffectSpec** and **ResilienceProfile**; can-deploy treats effect widening as breaking when declared; Gatekeeper surfaces effect summaries; `@hobo/testing-contract-harness` isolates pure contracts and runs never-retry fault injection. No Effect-TS/Polly/XState public dependency.
- **Station + pure Conductor.** `@hobo/stations` + `@hobo/economics-broker` — control-plane isolation, Rails, receipts pin `stationId` + `railHash`.
- **Trails + continuous identity.** `@hobo/trails` recipes and hands-off dual-path identity continuous (`@hobo/identity-core`); pure identity continuous needs zero Trail authoring. **`hobo login` defaults to fixture/local session material**, not production OIDC/SPIRE.
- **Live migration & upgrade executors.** `@hobo/trails` ships upgrade preflight/compatibility evidence, a real expand→backfill→contract executor over SQLite (snapshot-before-mutation, compat-gated destructive contract), pooled→siloed zero-loss tenant moves (fence → drain → export/import → checksum-gated reap), and CDC data-dual ports. The `migration.*` event bodies are pinned in `@hobo/data-events`' append-only golden-replay corpus with an upcaster-totality gate.
- **Budget-driven routing.** `@hobo/economics-dispatcher` (deterministic credit/budget selection, `dispatch.Decided`), `@hobo/economics-broker` budget threshold signals, and the `@hobo/stations` closed routing control loop + progressive health-gated cutover. `pnpm run staging:cutover` rehearses a health-gated backend swap on loopback. Its Cloudflare lane is gated and has not run live, and its Vercel lane is blocked.
- **Jurisdiction & residency.** Typed legal geography in `@hobo/core` (region→jurisdiction catalog, per-tenant residency constraints, fail-closed `evaluateResidency`) with a residency Gatekeeper gate, a residency policy pack, and OSCAL-aligned control→evidence packs in `@hobo/policy`.
- **Thin SaaS providers.** `@hobo/data-convex` — honestly-scoped capability classes, typed impedance limits, credential-gated Management API (fails closed without a broker-minted key).
- **Harness progressive delivery.** OpenFeature-shaped flag evaluation, delivery, and experiments in `@hobo/identity-core`; CD apply plane in `@hobo/control-plane`.
- **Connectivity foundations.** `@hobo/fleet-connectivity` — hierarchical naming (never bare `.hobo`), overlay/DNS, secretless connectors, env isolation, PAM hooks.
- **Messaging.** Unified `topic()` / messaging plane with Kafka and optional Dapr adapters; default remains the local in-process path.
- **Component host scaffolds.** `@hobo/runtime-wasm` (Wasmtime), `@hobo/runtime-oci` (kubectl transport), `@hobo/runtime-cloud-native` (local mock default). The CLI registers the credential-gated Cloudflare FetchHandler adapter explicitly. See [Component hosts](/HoBo/reference/component-hosts/).
- **Component builds.** `hobo build` compiles WebAssembly services with the real `componentize-js` or `componentize-qjs` toolchain and fails when it is unavailable. In the built-in `health` world, two builds of the same source and `SOURCE_DATE_EPOCH` on the same operating system give the same digest. Synthetic contract bytes exist only for tests that inject them.
- **Session Replay on every App Kit.** `@hobo/observability-replay` + default annotation on all App Kits (`api`, `web`, `service`, `ui`, `websocket`, `job`, `wasm-component`) — not only `web` (ADR-0137). Prefer **App Kit** over "membrane type" at Bindle authoring; WIT membrane stays ADR-0069. Local dual fixtures default-on; `hobo dev` wraps HTTP Kits with bootstrap + `/__hobo/replay/*`; production flag/sample gated; `hobo replay *`. See [Session Replay](/HoBo/reference/session-replay/) · [App Kits](/HoBo/primitives/app-kits/).
- **The MCP control surface.** The `hobo-mcp` binary (`@hobo/cli`) serves the **canonical verb set** as MCP tools over stdio, dispatching through the same command registry as the CLI, with verb/tool parity contract-tested, deny-by-default auth, and audited decisions. See [the MCP surface](/HoBo/agents/mcp/).
- **Login.** `hobo login` runs a real RFC 8628 device-code grant when an issuer is configured (`HOBO_OIDC_ISSUER` → OIDC discovery → device authorization → token polling → JWKS verification), fail-closed with typed remediation; the offline fixture session remains the no-issuer default. `hobo verify` runs the ADR-0146 residency dimension from environment-supplied tenant constraints (`HOBO_RESIDENCY_ALLOW` et al) through the policy layer.
- **Credential-gated live lanes.** Cloudflare and Vercel deploys unlock via env tokens; the real pinned Pulumi engine unlocks via `HOBO_PULUMI_LIVE=1`. These are opt-in; they are not the default offline path.
- **HoBo CI fleet balancing.** `@hobo/ci-core` holds dated financial models for twenty-one runner machine classes (the box, a remote ARC scale set, GitHub-hosted, Jog, Boat, Lizard, Depot, Blacksmith, and the sandbox providers Agent37, Modal, Daytona, E2B, Northflank, Freestyle, Blaxel and Cloudflare Sandbox), with documented machine limits for the providers read on 2026-11-10, prices a job through `@hobo/economics-pricing` and the Dispatcher, and admits each candidate through the shared budget policy; the box worker reports host health. Publishing the route table is **off by default, and no workflow reads it yet**; a hosted relay counts label-routed jobs against slots and budget and passes over rented providers that stop starting jobs, but neither has been observed on a deployed relay, and a local relay does neither; the sandbox providers in that list are modelled, but **no relay can start a runner on them**. See [HoBo CI](/HoBo/ci/).
- **Examples in the repo:** `hello-bindle` (`hobo up` after adapter build), `multi-cloud-shop` (local Yard kv+queue), `durable-agent` (**tests only**, no Bindle), `self-host-yard` (in-process Yard). Pages [Examples](/HoBo/examples/) run in the browser and can publish copies to connected targets; see [What setup takes](/HoBo/guide/setup-evidence/) for local browser measurements, requirements and limits.
- **Not yet shipped / design-stage:** npm registry publish, full certified multi-cloud provider adapters (fly/aws/azure/gcp production apply paths), Junction package maturity toward S4, production OIDC/SPIRE defaults, and alternate EventStore engines (`runtime-postgres` / Temporal / Restate / Cloudflare DO).

## How HoBo labels a run

The settings for each target and model provider on the [Examples](/HoBo/examples/) page use these labels. So does the output of `hobo plan`, `hobo up`, `hobo down` and `hobo dev`, in a terminal or through the MCP server.

| Label | What it means |
|---|---|
| **Simulation** | A stand-in answered. Nothing was deployed. |
| **Runs in this browser** | The app runs in your tab and stops when you close it. |
| **Local emulator** | HoBo stands in for the cloud service on your computer. |
| **Runs on this computer** | Your own containers or model server run on your computer. |
| **Live, verified** | A test passed on the real service in the last 30 days. The label names the run, revision, target and date. |
| **Live, last check expired** | The last passing test is more than 30 days old. |
| **Live, not verified** | The real service is used, but HoBo has no recorded test of it. |
| **Needs your account** | Connect an account or key first. |
| **Not supported** | The target can’t run this app. |
| **Not known** | HoBo can’t tell. Don’t read it as working. |

No target has a recorded live test today, so none is labelled “Live, verified”. The [provider matrix](https://github.com/Hobo-Labs/HoBo/blob/main/docs/reference/live-provider-matrix.md) lists what each provider adapter can do.

### What a recorded test covers

On the Examples page, **How it works and what it needs** lists the last test of each target. A test starts the app, checks that it answers, uses it once and cleans up. Backup and restore are listed too. Each step passed, failed, was never run or doesn’t apply.

A test counts only for the target and app version it ran on. If the app changes, it says “Not run since the app changed”. After 30 days it says “Last check expired”. A test that skipped the first use says “Not fully tested”, even if the server answered.

### A plan is not a deployment

`hobo plan` and `--what-if` show what would change. They change nothing and end with “Preview only, nothing changed.” A deployment is active only after `hobo up` reports success. `hobo down` removes it.

## How the build is staged

One leg at a time:

- **Local toolchain** — hello Bindle through CI with guards green. 
- **Local fidelity** — offline `hobo dev`, replay equals live. 
- **First cloud + Yard** — first provider and drift policy. 
- **Agent autonomy** — scoped agent auth and operator hooks. 
- **Multi-cloud** — overlays, placement across providers, Junctions. 
- **Extensibility** — provider generation and forge hooks. 
- **Production hardening** — HA/DR, canary, FinOps. 

## What “contract-pinned” means

Public surfaces — SDK signatures, CLI verbs, event families — are pinned by executable contracts and conformance suites. Documented examples track the canonical CLI. When this site changes, it is because the **product contract** changed, not because marketing drifted.

## Following along

- [Getting started](/HoBo/guide/getting-started/) 
- [Core concepts](/HoBo/guide/concepts/) 
- [Agent docs](/HoBo/agents/) and [`llms.txt`](/HoBo/llms.txt) 
