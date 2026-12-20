# `test/` — @hobo/cd-kube-fleet

| File | Covers |
|---|---|
| `realizer-conformance.ts` + `.test.ts` | The `Realizer` port properties for both realizers (never converged without observation, idempotent, observe never mutates, stale fence, abort, I1 mismatch, unmapped Camp, Secret refusal, outage, auth failure, secret-free records and metrics), answered from the `ocm conformance` and `karmada conformance` provider states. WP20 adds both realizers to the shared `@hobo/testing-conformance` suite at merge. The Deployment image realizer tests keep a scripted member-cluster API: no pact covers that boundary. |
| `ocm.test.ts` | §10 row "HoBo fan-out over OCM-backed Camps" (N single-cluster ManifestWorks, never a ManifestWorkReplicaSet), naming, feedback rules from `observe_fields`, `deleteOption` per `DepartureAction`, make-before-break, `keep`, apply failure, readiness, drift, fence re-stamp. Every request is answered from `cd_kube_fleet_ocm.pact.json`. |
| `karmada.test.ts` | Pinned to exactly one cluster, pinning violations, template conflicts, cluster-scoped refusal, departure preserve semantics, health, attributes, stale bindings. Every request is answered from `cd_kube_fleet_karmada.pact.json`. |
| `cluster-profile.test.ts` | ClusterProfile import yields `OBSERVE_ONLY` Camps posture can evaluate; claims, conditions, publish, host-side credentials never recorded, paging, watch with bookmarks and 410 re-list. Every request is answered from `cd_kube_fleet_cluster_profiles.pact.json`. |
| `config.test.ts` | Parse boundary and `kube_fleet.cue` agreement. |
| `kube.test.ts` | API client (credentials, status mapping, watch parsing) and plan resource rendering. Requests are answered from the Karmada and ClusterProfile pacts, with transport faults from `chaosTransport`. |
| `architecture.test.ts` | I11 scan (no Kubernetes type in `@hobo/cd-core`), dependencies, no client library, no forbidden fleet-manager resources, public surface. |
| `kind-lane.test.ts` | Live lane against kind-hosted hubs (`test:integration`, not the unit run); skips naming the missing variables. |
| `support/pact-world.ts` | Loads provider states from `contracts/pacts/`, replays them with `pactBackedTransport` and `chaosTransport`, and asserts after each test that every request matched the pact and every scheduled fault fired. `pactHub` moves a realizer through a sequence of provider states (`enter`), one per hub snapshot between controller runs or out-of-band edits; inside one state a read recorded again after a write is answered through a `PactLifecycle` derived from the recorded order (`recordedLifecycle`). Before any state is entered the hub answers nothing, so a call counts as unmatched. |
| `fixtures.ts` | Resolved sets, inputs, configs. |

## Runbook

| Symptom | Action |
|---|---|
| CUE tests skipped | No `cue` binary: run `scripts/dev/bootstrap.sh` (installs the pinned CUE under `.tools/`). |
| kind lane skipped | Expected without hubs; see the package README "Live kind lane". |
