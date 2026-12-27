# `@hobo/cd-core/service` — service host and read API (WP12: C13)

Two pieces, both built only on the frozen ports in `../ports.ts`:

- **`createCdService`** implements the frozen `CdService` (`start`, `ready`,
  `drain`) plus `tick()` and `health()`. It is the long-running host behind
  `hobo serve cd` (composed by WP18), modelled on the CI relay host.
- **`createCdControlApi`** is the `/v1/cd/` HTTP surface that
  `@hobo/ui-control-api` mounts (`createControlApiServer({ cd })`). It answers the
  read routes and the SSE stream itself and hands every other `/v1/cd/` path
  (enrollment, leases, feed, blobs, observations, checkpoints) to the delivery
  feed (`../feed`) unchanged, so one mount serves operators and agents.

```ts
import { createCdControlApi, createCdService } from "@hobo/cd-core/service";

const service = createCdService({ store, tenant, now, cd, reconcilers, retention,
  tickIntervalMs: CD_DEFAULTS.serviceTickMs, principal, telemetry });
await service.start();
const control = await createControlApiServer({
  hoboHome, cd: createCdControlApi({ store, tenant, now, cd, topology, service, telemetry }),
});
// on SIGTERM:
await service.drain(AbortSignal.timeout(25_000));
```

## Architecture

- **Commands and events.** The host issues no commands of its own; it calls
  each module's tick, and the modules (actors over their journal streams)
  append the events in `CD_EVENTS`. The read API never appends.
- **Event store.** One `DurableEventStore` (SQLite single-node, Postgres
  multi-node). Readiness probes it; the SSE stream tails it by position with
  `readAll`.
- **Projections and read store.** Every read route is a pure fold over the
  modules' projections (`DesiredStateReader`, `CampInventory`,
  `FanoutController.get`, …), which are the materialized views and the read
  store; the API keeps no state, so any replica serves any request. No
  snapshot is cached here — module snapshots stay inside the modules.
- **Parse, don't validate.** `parseReadRequest` turns a raw request into a
  `CdReadRoute` of parsed, derived types (`PathName`, `CampId`, `Digest`,
  `EventPosition`, `ConditionFilter`, `TaintFilter`, `FailoverState`) once;
  nothing past `routes.ts` re-checks a string.

The support custody endpoint at `GET /v1/cd/builds/{id}/custody` returns
artifact digests, artifact classes, provenance statement digests, and current
custody disposition. It uses the artifact journal, bytes store, and builds
retirement and yank facts. A retired build can still have local bytes.
Remote artifacts without local bytes report unavailable. Pack manifests use
`application/vnd.hobo.pack-manifest.v1+json`. An explicit
`hobo.cd/replaces-build` label links same-Bindle build records by digest.
Responses omit coordinates, signers, actor identities, and provider details.

## Tick loop

One tick every `tickIntervalMs` (default `CD_DEFAULTS.serviceTickMs`, 1 s),
never overlapping, in this order (`CD_SERVICE_STEPS`):

| # | Step | Port call |
|---|---|---|
| 1 | `sources` | `BuildSources.tick` (scheduled polls, webhook nudges) |
| 2 | `inventory` | `CampInventory.tick` (lease/credential/claims conditions, automatic `NO_PLACE`) |
| 3 | `pipelines` | `PipelineController.tick` (availability, auto-promotion) |
| 4 | `promotions` | `PromotionService.tick` (in-flight sagas) |
| 5 | `verification` | `VerificationEngine.tick` |
| 6 | `rollouts` | `RolloutOrchestrator.tick` |
| 7 | `fanout` | `FanoutController.tick` (under `cd:fanout:<id>`) |
| 8 | `failover` | `FailoverController.tick` |
| 9 | `posture` | `PostureService.tick` |
| 10 | `escalations` | `Escalations.tick` when the host was given `escalations`, else skipped |
| 11 | `previews` | `PreviewEnvironments.expirePreviews` |
| 12 | `retention` | `BuildLedger.retire(policy)` per `RetentionPolicyRecord`, at most once per `retentionIntervalMs` (default 1 h) |

The host makes no delivery decision: every step is the module's own "safe to
repeat" tick, so a crash anywhere resumes by observation. Each tick first
probes the journal (`readAll({limit: 1})`); when the probe fails no module step
runs. A step that throws is isolated (the rest of the tick still runs) and is
reported in `health()`; a step still running after `stepTimeoutMs` (default
30 × tick, at least 30 s) is reported failed and skipped on later ticks until
it settles, so ticks never stack.

Reconcilers (`CampReconciler.run(signal)`) are supervised: a run loop that
exits or throws before drain is restarted with backoff (1 s doubling to the
30 s lease TTL; reset after a run that lasted at least that long).

## Readiness

`ready()` is true only when the service is started and not draining, the
journal probe passed, every reconciler run loop is alive (each holds its
per-Camp `cd:camp:<id>` leases), and the last `sources` step succeeded.
`health()` returns one check per dependency and step (`store`,
`reconciler:<id>`, `step:<name>`, `drain`). `GET /v1/cd/ready` reports 200
when ready and 503 with `not-ready` reasons for failing checks. Its report
keeps the fixed service and step check names, groups reconciler checks under
`reconcilers` and other host-specific checks under `dependencies`, and uses
fixed `ok` or `unavailable` details. The in-process `health()` method retains
the original names and details. Hosts can use `sanitizedCdHealth` when
exposing readiness through another surface. Network readiness fails closed on
nonboolean check values, missing `started`, `store`, or `step:sources` evidence,
and a reported failure of a gating check.
Reconciler, issuer, and conductor checks gate when supplied; non-gating step
failures remain visible without blocking readiness.

## Drain

`drain(signal)` stops the loop, aborts the reconcilers' signal (each releases
its leases and returns), and waits for the in-flight tick and every run loop —
or until `signal` aborts, whichever is first. It always returns by the
deadline; what was still pending is reported as `drain-deadline-exceeded` in
`health()` and those leases expire after their TTL.

## Read API (`/v1/cd/`, GET only)

| Path | Value |
|---|---|
| `/v1/cd/pipelines/{name}` | graph: per node `edges`, `camps` (current build + Set per Camp), `available` builds, and for placed nodes `placement`, `decisionId`, `qualified`; `delivery` holds what an operator decides on: automatic-promotion `holds`, `candidates` with `lineage` (`ready`, `soaking`, `none`) and `remainingSoakMs`, lineage `exemptions` apart from promotions awaiting `approvals`, `moving` and the last five `finished` promotions with their reasons, and each Camp's `verifications` including re-runs; `proposals` lists the actions on this pipeline's application that agents proposed and nobody has decided |
| `/v1/cd/builds/{id}` | Builds (id or alias) with a timeline across Camps: `recorded`, `promotion`, `qualified`, `approved`, `yanked`, `retired` |
| `/v1/cd/promotions?camp=&limit=` | promotions (limit 1–1000, default 100) |
| `/v1/cd/camps?set=&taint=&condition=` | inventory; `taint` = `NO_PLACE`/`NO_RUN`/key; `condition` = `READY`, `READY=false`, … |
| `/v1/cd/camps/{id}/status` | current Set, last reconcile observation, drift summary, inventory status |
| `/v1/cd/camps/{id}/inventory` | declared topology and observed status |
| `/v1/cd/placements/{name}/decisions/{id}` | a recorded placement decision |
| `/v1/cd/fanouts/{id}` | fan-out status |
| `/v1/cd/failovers?state=` | failovers, most recent first |
| `/v1/cd/compliance?camp=&rail=` | compliance records (all Camps when `camp` is omitted) |
| `/v1/cd/ready` | readiness report |
| `/v1/cd/openapi.json` | OpenAPI 3.1 of these routes (merged into `/v1/openapi.json`) |
| `/v1/cd/stream` | SSE of every `cd-*` journal fact |

Records are canonical protobuf JSON of `hobo.cd` (camelCase, enum names,
64-bit integers as strings) in the feed's envelope, `{ok: true, value}` or
`{ok: false, reasons: [ReasonRecord]}`. Queries are parsed once into
`CdReadRoute` (`routes.ts`); bad input is `query-invalid` naming the parameter.

**Stream.** `id: <journal position>`, `event: <event type>`, `data:
{position, streamId, type, ts, data}`. Resume with `Last-Event-ID` (or
`?after=`; the header wins): frames start strictly after it, so nothing is
skipped or repeated. `?types=` filters by event type. A heartbeat comment
every 15 s; the response ends with `event: end` after the 55 s long-poll bound
and EventSource reconnects with the last id. Inventory, placement, fan-out,
failover, policy and compliance facts are all journal events, so everything
the read routes show is also on the stream. A journal failure ends the stream
with `event: error` (`store-unavailable`).

**Contract.** `packages/internal/ui/control-api/contracts/pacts/control-api-cd.pact.json`
(consumer `@hobo/cli`, provider `@hobo/ui-control-api`), verified in
`test/service/pact.test.ts` against the real handler; every response is also
validated against the schema the OpenAPI document declares for its path and
status. Envelope and view shapes are constrained in
`packages/internal/ui/control-api/data-models/control_api.{proto,cue}` (`Cd*`).

## Preview an agent release proposal

Register `ReleaseActionPorts.proposals` on the trusted CD host and expose
only the action service's `preview` method to the read client. Authenticate
the caller and delegation chain on the host. Use `mayRead` for current
subject and destination grants. Use `snapshot` to join the immutable
release, live capability probes and target inventory with the release
projection's observed state, pending approvals and at most 16 recent
promotion digests. Set `observed.revision` to the current predecessor ID
in the same namespace as the plan. Evidence must come from the existing
release authority for that exact plan and assignment. Keep provider
credentials, policy evaluators and raw inventory on the host.

Pass a strict v1 `propose` draft naming the release digest, expected
version, app, target digest, reason and a request key. Preview checks
the frozen plan and evidence without claiming a journal operation. It
returns sanitized desired and observed exposure, evidence, generation,
destination, policy, predecessor and source identities plus a single
bound command. Use the returned command unchanged through the existing
governed `POST /v1/cd/actions/propose` operation. An accepted proposal
only requests review. Approval, execution and recovery keep their
separate permissions. No write method is added to the GET control API.

Observations must be less than 60 seconds old and have a known exposure
unit and denominator. This path accepts verified content digests with
identical-byte assurance. Hold provider-only revisions for operator
review. Refresh a stale preview after any change to the target,
predecessor, policy, approvals, generation or verification. An absent
proposal reader blocks agent proposals. Ordinary reconciliation and
non-agent clients without this reader retain the existing command path.

## Delivery actions

`createDeliveryActions` gives the CLI, MCP and the dashboard one set of typed
commands (`data-models/delivery_actions.cue`). The composition exposes it as
`cd.deliveryActions`.

| Verb | Runs | Needs |
|---|---|---|
| `promote-origin` | `pipelines.promoteByOrigin`; selecting the automatic candidate again releases its hold | pipeline, node, origin, idempotency key |
| `approve`, `reject` | the decision on a promotion or on a proposal | the id; `reject` also a reason |
| `abort` | `promotions.abort` | promotion id, reason |
| `retry-verification` | `verificationCommands.rerun` | verification id, reason, idempotency key |
| `rollback` | `promotions.rollback` | Camp, reason, idempotency key, optional Set |
| `canary-trial` | records the grant for one [staging canary trial](../rollout/README.md#staging-canary-trial); only an agent can propose it | promotion id, Camp, mode, scope, reason, idempotency key |

An agent, or anyone acting for one, may only propose. `promote-origin` then
starts a promotion that waits for approval. The other changes are journaled as
`delivery.ActionProposed` in `cd-delivery-<proposal-id>`, and the same request
returns the same proposal. A person who holds the grant for the proposed
action approves it, which runs it as that person, or rejects it with a reason.
Once a proposal is decided, the same request returns the recorded outcome: what
it applied, why it was refused, or the reason it was rejected. A rollback
proposal can no longer be approved once its Camp runs another build. The
rollback checks the proposed build again while holding the Camp claim, so
a deployment during approval leaves the new build in place. A rollback key
that already ended returns `delivery-action-ended` when the Camp
has changed since. An approved proposal that could not run yet, for example
because its Camp is held, stays open: approve it again to finish it. An
undecided proposal expires after
`CD_DEFAULTS.approvalTtlMs`.

A host with release roles checks each verb with `releaseVerbFor` and
`roleAdmits`, the table release actions use:

| Role | Delivery verbs |
|---|---|
| `approver` | `approve`, `reject` |
| `executor` | `promote-origin`, `abort`, `retry-verification` |
| `incident-operator` | `abort`, `rollback` |
| `proposal-agent` | proposals, for an agent or anyone acting for one |
| `reader` | none |

A caller limited to some applications passes a `DeliveryScope`. An action on
any other application's delivery, or from another tenant, returns
`delivery-action-not-found` and journals nothing. `parseDeliveryAction` and
`deliveryActionResponse` are the HTTP boundary: 200 when applied, 202 when
proposed, and 403, 404 or 409 when refused.

## Typed failures (`SERVICE_FAILURES`)

| Code | HTTP | Meaning |
|---|---|---|
| `route-unknown` | 404 | not a read route (feed paths fall through first) |
| `method-not-allowed` | 405 | read routes are GET only (`allow: GET`) |
| `not-found` | 404 | id or name unknown |
| `query-invalid` | 400 | bad query/path parameter; `subject` names it |
| `last-event-id-invalid` | 400 | not a decimal 64-bit position |
| `store-unavailable` | 503 | the journal failed |
| `view-failed` | 500 | a module projection threw |
| `not-ready` | 503 | readiness check failing |
| `step-failed` | — | a tick step threw or timed out (health) |
| `reconciler-crashed` | — | a reconciler run loop exited (health) |
| `drain-deadline-exceeded` | — | drain returned at its deadline (health) |
| `already-started` | — | `start()` called twice (`CdServiceError`) |

## Telemetry (through `TelemetrySink`)

Service: `hobo.cd.service.tick_ms`, `hobo.cd.service.step_ms` (`step`,
`outcome`), `hobo.cd.service.step_failures` (`step`),
`hobo.cd.service.ready` and `hobo.cd.service.store_up` (gauges, 0/1),
`hobo.cd.service.reconciler_restarts` (`reconciler`),
`hobo.cd.service.retention_retired`, `hobo.cd.service.drain_ms`
(`completed`). Read API: `hobo.cd.api.requests` (`route` = first path segment,
`status`), `hobo.cd.api.request_ms`, `hobo.cd.api.stream_frames`. Emission is
best-effort; a broken exporter never affects the loop.

## Runbook

- **`/v1/cd/ready` is 503 with `store`.** The journal probe failed; no module
  step runs until it recovers, and readiness returns by itself on the next
  successful probe. Check the SQLite file / Postgres connectivity (pool,
  statement timeout). Agents keep their leases until TTL and resume by
  observation.
- **503 with `reconciler:<id>` / `reconciler-crashed`.** A run loop exited; the
  host restarts it with backoff (≤ 30 s). If it keeps crashing, read the detail
  (lease refusal, store error, realizer error) and follow the reconcile
  runbook. `hobo.cd.service.reconciler_restarts` climbs while this happens.
- **503 with `step:sources`.** Discovery failed (registry/Git host
  unreachable or credentials wrong). Promotions of existing builds still run;
  a new build waits. See the sources runbook.
- **`step:<other>` failing but ready.** Only store, leases and sources gate
  readiness; other steps retry every tick. A step reported as exceeding its
  deadline is skipped until its earlier call settles — look for a hung
  provider call in that module.
- **Drain reports `drain-deadline-exceeded`.** A reconciler or the in-flight
  tick did not stop in time; the process can exit anyway. Its leases expire
  after 30 s and another holder resumes by observation (no double writes: the
  fence refuses the old holder).
- **Retention never runs.** It runs on the first tick and then at most once per
  `retentionIntervalMs` (1 h); check `step:retention` and
  `hobo.cd.service.retention_retired`.
- **SSE clients see repeated or missing facts.** They must resume with the last
  `id:` they received as `Last-Event-ID`; `event: end` after 55 s is expected.
  A malformed id is refused with `last-event-id-invalid`.
- **A read route returns `view-failed`.** A module projection threw; the
  `subject` names the route. Check that module's runbook; the service log has
  the stack.


For a Camp, the status API and `hobo cd camp show <camp> --format json`
expose the same `drift` object. `resources` lists differences from the latest
journaled observation. `proposedDiff` lists the affected resources and fields
when that observation proposes a change. The journal retains field names and an
outputs hash, so the summary does not contain old and new field values.

The fleet equivalent of an Argo CD ApplicationSet uses a named Camp set to
select inventory, a Placement on a pipeline node to select targets for that
node, and a journaled fan-out to track the resulting promotions. List the
selected Camps and their current Sets through `GET /v1/cd/pipelines/{name}`
and inspect fan-out progress with `hobo cd fanout show --pipeline <name>
--node <node>`. The pipeline API route test covers a placement-selected fleet.

`trails` records a target's converged or blocked state once, until that state
changes, so repeated host reports don't push out the decision behind a release.

Release, plan, and operation reads give the decision behind a hold in the
`reasons` list:

| Reason | Meaning |
|---|---|
| `REVOKED`, `DENIED` | The release was withdrawn, or a reviewer rejected the plan. |
| `OUTSIDE_WINDOW` | The change window is closed and at least one destination is unfinished. |
| `APPROVAL_REQUIRED` | The plan waits for an independent approval. |
| `HEALTH_BREACH` | A step failed its health policy, or the current sample is unhealthy. |
| `RECOVERY_UNAVAILABLE` | A step failed, and the journal holds no healthy, unwithdrawn revision to return to. |
| `HEALTH_UNKNOWN` | No current health sample applies and nothing else holds the release. A paused or blocked step reports its `rolloutStatus` instead. |
| `INSUFFICIENT_EVIDENCE` | A submitted operation ended without a proven result. |
| `UNKNOWN_OUTCOME` | The host could not confirm how a step ended. It does not send that write again. |

After `UNKNOWN_OUTCOME`, check what the destination serves, because the new
revision may already be live. This happens when the host dies while it writes or
checks a release and nobody finishes the work within two minutes. The step's
`desired` entry then carries `campId`, `operationId` and `currentSetId`, the last
Set the journal records for that Camp. On the CD host, name that Set:

```sh
hobo cd rollback --camp <campId> --to <currentSetId> --reason unknown-outcome --idempotency-key keep-<operationId>
```

The `keep-` prefix matters: an interrupted restore can already hold
`<operationId>` as its own key. The command ends the interrupted rollout and
frees the Camp. The Camp keeps the Set you name, and nothing is sent to the
provider again. Then propose a new plan, which
writes the release again and runs its own health checks. If the entry has no
`currentSetId`, propose the new plan without a rollback: the step never started,
the Camp has no Set, or a later promotion or rollback already changed the Camp.

A release whose authority could not be checked, or whose check was cancelled,
stays `running` while nothing was sent. The host records no stop, reports the
redacted cause on its `promotions` step, and checks again on the next pass. A
host that was suspended for longer than its Camp lease is treated the same way. If
the plan expires first, even while a step is being checked, the operation ends as
`cancelled` with `STALE_PLAN`. A direct action answers `AUTHORITY_UNAVAILABLE` or `CANCELLED` with status 503:
inspect the release, then submit a new request. The same idempotency key returns
the recorded answer, and a proposal derives its key from its reason, so give the
new proposal a different reason. Only `REVOKED` needs renewed authority.

A `rolloutStatus` of `NOT_STARTED` means the host stopped before it sent
anything, and the journal proves it: no step has a result, and no Camp was
claimed. The operation is `cancelled` with the reason `STALE_PLAN`. The host does
not send the plan by itself, and the plan cannot run again. Propose a new plan;
no rollback is needed. Before the host records this, it takes over the
lease of every Camp in the plan, so a run that was only paused is refused when
it wakes. These always end as `UNKNOWN_OUTCOME`: a hosted step or a restore that
was recorded, any plan with a native step, and a plan whose Camp lease someone
else holds.

Each `desired` entry also carries what the journal proves about its
destination:

- `stable` is the last revision that served the whole destination and passed
  every step. A promoted candidate appears there with its own digest. A partial
  rollout does not replace it.
- `breach` appears on a failed step with the decision `reason`. `previous` names
  the newest healthy release, plan, version and digest from before the failure.
  `restoredBy` names the reviewed `restore` plan that later returned to that
  release and passed. It disappears if that restore later fails its health
  policy.
- `hold` is `OUTSIDE_WINDOW` on an unfinished step whose own plan has a closed
  change window. Other destinations of the release do not carry it.

A withdrawn release is never offered as `stable` or `previous`, and neither is
a revision that later failed on the same destination, whichever release carried
it. An earlier healthy revision takes its place. The view reads
the HoBo journal only, so a revision changed directly at the provider does not
appear in either field.

## Observe a release

Observation is off by default. Pass `releaseWatches` to `createCdService` to
watch the canaries of named Camps. Each watch needs the SQLite journal and acts
only on the host that holds the Camp's lease.

Two jobs run on their own timers, apart from delivery steps and from each
other. `observe` reads the error rate, availability and reconciliation lag of
the old and new version for each whole minute, and journals the reading.
`deliver` sends incident notices. A stalled metric read or an unavailable model
cannot hold up a notice, because no notice waits for either.

`response: "observe"` never changes traffic and suits every environment.
`response: "supervised"` also proposes an `abort` of the canary, once for each
incident, when the new version is above the error limit and the old one is not.
The proposal acts only after a person approves it. The watch withdraws it if the
incident ends first. The service refuses to start a supervised watch outside
`staging`.

If the new version cannot be reached and the old one can, the new one counts as
down. A minute with fewer than `minRequests` repeats the last measured error
rate for up to two minutes, and counts as a `telemetry-gap` after that.

After a restart the watch continues from the journal. It reads the error rate
of up to 15 minutes that it missed. Nobody checked availability in those
minutes, so they count as a `telemetry-gap` and never as proof of recovery.

A Camp takes either a release watch or a [canary trial](#staging-canary-trials),
because the reduction to 0% would look like an outage.

Read the `release-watch:<camp>` check for the state, the detection time and the
recovery time. It does not change service readiness.

| State | Meaning |
|---|---|
| `no-lease` | another host holds the Camp |
| `idle` | no canary is live |
| `warming` | fewer than five whole minutes were read |
| `watching` | no incident is open |
| `incident` | an incident is open and the canary still serves |
| `recovering` | the canary is gone and the service is not yet proven healthy |
| `recovered` | the service was healthy for five whole minutes |
| `superseded` | another version replaced both |
| `unverified` | the canary has been gone for 30 minutes and nothing measured was wrong, but recovery could not be proven |

While an approval is open, the detail names the proposal. If the proposal is
refused, it names the reason.

`hobo.cd.release_watch.incident_seconds` records how long each incident lasted.

### Staging canary trials

Pass `canaryTrials` to `createCdService` to run bounded
[canary trials](../rollout/README.md#staging-canary-trial) on staging Camps. It
is off by default. Each trial has its own timer, so a slow delivery step cannot
hold up its deadline. Read the `canary-trial:<camp>` check for its state. It
does not change service readiness. `watching` means that the release was judged
and needs no trial. `unassessed` means that it could not be judged, because a
gate is closed or five complete minutes of errors are not available.
