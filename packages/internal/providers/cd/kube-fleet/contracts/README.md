# `contracts/` — hub boundaries (PACT)

| Pact | Consumer → provider | Pins |
|---|---|---|
| `pacts/cd_kube_fleet_ocm.pact.json` | `HoboCdKubeFleetOcmRealizer` → `OpenClusterManagementHub` | First converge (list, create one single-cluster ManifestWork with feedback rules and deleteOption); recorded work statuses for converged, apply-failed and not-yet-reported. The `ocm …` states record each hub snapshot of the realizer scenarios: fan-out over six Camps, `deleteOption` per departure action, make-before-break with the superseded work's `deleteOption` replaced and deleted, missing and zero ready replicas, feedback off, works edited or deleted on the hub, fence re-stamps, the conformance passes, a 503 outage and a refused token. |
| `pacts/cd_kube_fleet_karmada.pact.json` | `HoboCdKubeFleetKarmadaRealizer` → `KarmadaControlPlane` | First converge (policy pinned to one member before the template); recorded ResourceBindings applied and Healthy on the member, and bound to a second member (pinning violation); a template create refused with 409 AlreadyExists. The `karmada …` states record each hub snapshot of the realizer scenarios: departures that delete compute and preserve data, kept templates, a template owned by another Camp, Unhealthy members, policies re-targeted out of band, stale bindings and bindings without a template revision, the conformance passes, a 503 outage and a refused token. |
| `pacts/cd_kube_fleet_member_deployments.pact.json` | `HoboKubeImageRealizer` → `KubernetesMemberClusterApi` | Hand-authored, not provider-verified: the member cluster's `kube-system` Namespace read; the Deployment read before the rollout, after it and after the restore; the JSON patches that pin the approved image and restore the previous one, each guarded by `test` operations on uid, resourceVersion, container name and image; the ReplicaSet and Pod lists an observation reads. |
| `pacts/cd_kube_fleet_cluster_profiles.pact.json` | `HoboCdKubeFleetClusterProfileInventory` → `ClusterInventoryApiServer` | A recorded ClusterProfile list (two valid, one invalid); a cluster-wide list whose two profiles map to one Camp id; two pages joined by a `continue` token under a label selector; a watch with an ADDED, a BOOKMARK and a DELETED event, then an `Expired` (410) error event; a list refused with 401 and with 403. |

The pacts use Pact specification 3.0.0: each interaction names its
`providerStates`, and the query is part of `path`, sorted as the client
sends it.

`consumer/hubs.consumer.test.ts`, `test/cluster-profile.test.ts`,
`test/kube.test.ts`, `test/ocm.test.ts`, `test/karmada.test.ts` and the
Realizer conformance suite (`test/realizer-conformance.ts`) replay one or
more provider states of a pact in process through
`test/support/pact-world.ts`, which serves recorded responses with
`pactBackedTransport` and injects transport faults with `chaosTransport`
(`@hobo/testing-core`). After each test it asserts that every request matched
a recorded interaction by method, path and query, recorded headers and
recorded body subset, and that every scheduled fault fired. The consumer
test also checks the calls were sent in the recorded order, then checks how
the recorded responses are interpreted. Response bodies follow the upstream
API references (OCM `work/v1`, Karmada `policy/v1alpha1` + `work/v1alpha2`,
`multicluster.x-k8s.io/v1alpha1`, Kubernetes `meta/v1` `Status` and watch
events), including server-populated fields (`uid`, `resourceVersion`,
defaulted template fields) the realizers must tolerate; the scenario states
carry the server-populated fields the realizers read (`resourceVersion`,
`generation`, statuses and feedback). No interaction
carries a real token or cluster: the values are fixtures. The live `kind`
lane (`test/kind-lane.test.ts`) is the provider verification against real
hubs.

Still served without a pact:

- The Deployment image realizer's apply, observe and restore path in
  `test/realizer-conformance.test.ts` replays
  `pacts/cd_kube_fleet_member_deployments.pact.json` through
  `pactBackedTransport` with a lifecycle over the Deployment's versions. Its
  refusal, handoff, revocation and watch-interruption cases still use the
  scripted member cluster in that file, because each needs a Deployment state
  the pact does not record.
- `test/kube.test.ts` keeps two scripted answers no request of this package
  draws from a hub: a 422 Invalid and a watch event of an unknown type.

## Runbook

| Symptom | Action |
|---|---|
| A consumer test fails on a request mismatch | The package changed what it sends. If intended, update the pact interaction and say why in the commit; the provider (hub API) must still accept it. |
| A change to a rendered ManifestWork, PropagationPolicy or template fails several `ocm …` or `karmada …` states | Every state records the bodies the realizer sends and the objects the hub returns, digests included. Update the request body and the recorded response of each affected interaction together, keeping the provider state's hub snapshot unchanged. |
| A hub upgrade changes a status shape | Record the new response into the pact, then fix the parser in `src/ocm/manifest-work.ts`, `src/karmada/policy.ts` or `src/cluster-profile/parse.ts`. |
