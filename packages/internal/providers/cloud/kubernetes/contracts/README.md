# Contracts

One boundary crosses out of this package: the Kubernetes apiserver. Three pact
files describe the surfaces this package calls on it.

## `provider-kubernetes-apiserver.pact.json`

The consumer-driven contract for the core/v1 and apps/v1 surfaces this package
calls. `@hobo/cloud-kubernetes` is the consumer; the apiserver is the
provider.

`test/contract.test.ts` replays every interaction in that file through the real
`createKubernetesApiClient`, asserting that the request the client emits still
matches the one the pact declares — method, path, headers and the **whole
rendered manifest** — and that the client behaves as documented when handed the
pact's recorded response. The fake sits at the HTTP seam; the parsers, the
manifest renderers, the guarded transport and the driver are all real.

**Only the consumer half is verified.** Nobody can verify a cluster's half
offline, and this package's default test lane starts no cluster. The pact
therefore does two jobs: it pins what this client sends, and it records — with a
`metadata.source.checkedAt` date — what a human last observed the apiserver
sending back. When someone re-checks the surface, the diff against this file is
the review.

### Interactions

| Interaction | What it pins |
|---|---|
| create the placement namespace | `POST /api/v1/namespaces` and the exact Namespace manifest, including the `app.kubernetes.io/managed-by` label and the `hobo.dev/created-for` annotation a retry recognises it by |
| AlreadyExists on that create | A 409 is not a failure — it is the second run of the same deploy |
| read the existing namespace | Adoption is a re-read, and the adopted record is marked as *not* created here, unless the namespace carries HoBo's annotation |
| create the workload deployment | The whole Deployment manifest: `maxSurge: 1`, no service-account token, no privilege escalation, all capabilities dropped, resources in normalized units |
| create the ClusterIP service | ClusterIP only, one named port, selector matching the deployment |
| AlreadyExists on the deployment or service create, then the read back | A retry continues with the object HoBo created; the `hobo.dev/placement` annotation says it is the same placement |
| rollout half converged | `readyReplicas < desiredReplicas` reads as `progressing` |
| rollout complete | `available`, with the controller's observed generation current |
| rollout past its progress deadline | `failed` **while every replica counter looks healthy** — the case that justifies deriving a phase instead of reading one |
| 403 Forbidden | Maps to `PROVIDER_AUTH_FAILED`, carrying the `Status.reason` |
| namespace DELETE | Answers `Terminating`, so the outcome is `deleting`, not `deleted` |
| namespace NotFound | The only evidence that turns `deleting` into `deleted` |

## `provider-kubernetes-resolvers.pact.json`

The calls the resource resolvers make: a Deployment in the order a reconcile,
an update and a delete make them, the first reconcile of a Service, a Job, a
CronJob and a PersistentVolumeClaim, and a Secret through create, adoption,
rotation, a dropped key, a type the request did not ask for, and delete. `test/resolvers.test.ts` drives
the Deployment and Secret resolvers through `pactBackedTransport` with a lifecycle
(absent, then present after the create, absent again after the delete). Each
test asserts that every request matched a recorded interaction, with its
recorded headers and body, and counts creates, so reconciling twice is shown to
create once. The responses were written by hand from the Kubernetes API
reference for `v1`, `apps/v1` and `batch/v1` objects and `Status` failures,
with manifests the apiserver would accept (a Job with a pod template, a CronJob
with a schedule, a PersistentVolumeClaim with an access mode and a storage
request). The Secret interactions carry synthetic fixture material, base64 of
the UTF-8 bytes, so a latin1 encoding fails the body match. The refusal, credential and
transport-guard cases still use an in-test fake: they assert what the resolver
refuses before or instead of an apiserver answer, which a pact does not record.

| Interaction | What it pins |
|---|---|
| read a Deployment that is not there | A 404 `Status` reads as absent, so the resolver creates |
| create the Deployment the request authored | `POST` of the manifest built from the request: `apps/v1`, the name and namespace the request owns, its spec, the `app.kubernetes.io/managed-by: hobo` label and the `hobo.dev/owner` annotation |
| read the Deployment it created | A second reconcile adopts it and sends no second create |
| merge-patch a changed Deployment spec | `PATCH` with `application/merge-patch+json` carrying the spec and the uid of the object that was read |
| delete the Deployment | `preconditions.uid` names the object that was read; a 200 `Status` of `Success` |
| read a Secret that is not there, then create it from the host's custody | `POST` of `v1` `Secret`, type `Opaque`, `data` holding exactly the encoded keys the custody returned |
| read the Secret it created | Matching `data` adopts it with no patch; outputs name the keys and never a value |
| merge-patch a rotated Secret's data | `PATCH` with `application/merge-patch+json` carrying the uid and the whole `data` map |
| merge-patch a Secret whose password key was dropped | The dropped key is sent as `null`, because a merge patch keeps every key it does not name |
| read a Secret whose type is not the one requested | The resolver reports the immutable `type` as drift and sends nothing |
| delete the Secret | `preconditions.uid` names the Secret that was read; a 200 `Status` of `Success` |
| read a Job created from an earlier pod template, and a PersistentVolumeClaim bound at a smaller size | A spec fixed at creation that differs from the request is reported as drift and adopted; nothing is patched |
| read, then create, a Service, a Job, a CronJob and a PersistentVolumeClaim | Each kind goes to its own API root (`/api/v1` or `/apis/batch/v1`), and a Service publishes its in-cluster DNS name |

## `provider-kubernetes-arc-runner-sets.pact.json`

The contract for the Actions Runner Controller and batch surfaces
`createArcRunnerSetClient` calls on behalf of `hobo ci fleet caches`. It is
hand-authored: the responses were written from the Kubernetes API reference
(`AutoscalingRunnerSet` from ARC's `actions.github.com/v1alpha1` CRD, `Job`
from `batch/v1`, `Status` failures). No provider has verified this pact.
`test/arc-runner-sets.contract.test.ts` drives the real client and guarded
transport through `pactBackedTransport`, requires every request to match a
recorded interaction (path and query, `Accept`, `Content-Type` and bearer
token, body) with no fidelity violation, and asserts the whole body sent.
Interactions on one path differ by what was sent: the stale `resourceVersion`
is the conflicting patch, a read-only service account's token is the
forbidden one, and a lifecycle answers the second create of the same Job with
`AlreadyExists`. An unrecorded token or patch body is reported as a fidelity
violation. `apps/cli/test/ci-fleet-caches.test.ts` asserts the verb sends
exactly the pact's patch and Job bodies.

| Interaction | What it pins |
|---|---|
| list the runner scale sets | `GET …/autoscalingrunnersets`; the verb's default targets are every scale set it lists |
| read one runner scale set | `GET …/autoscalingrunnersets/<name>` with the runner template the patch is computed from |
| NotFound for a scale set | A 404 reads as absent, not as a failure to retry |
| JSON-patch the node caches | `PATCH` with `application/json-patch+json`: a `resourceVersion` `test`, then the hostPath volumes, the `hobo-cache-owner` init container, the runner's mounts and env |
| resourceVersion test no longer holds | A patch testing a stale `resourceVersion` answers 422: the object moved under the patch, so `PROVISIONING_CONFLICT`, run again |
| not authorized | A read-only service account's patch answers 403, which maps to `PROVIDER_AUTH_FAILED` |
| create the store prewarm Job | `POST …/jobs` with the whole Job, labelled with its scale set and commit |
| AlreadyExists on that create | A 409 means this commit's prewarm already ran or is running |
| prewarm Jobs by label | `GET …/jobs?labelSelector=hobo.ci/store-prewarm=<scale set>`; `--status` reads the newest one's conditions |

### Why the manifest is compared whole

A pact that only checked the method and path would pass while this driver
quietly stopped setting `automountServiceAccountToken: false`, or inherited the
25% `maxSurge` default that the replica bounds in
`data-models/provider_kubernetes.cue` depend on. The rendered manifest *is* the
request, so the request assertion compares all of it.

### Credentials in this directory

There are none, and `test/contract.test.ts` asserts it: no bearer token, no
compact JWS, no PEM private key appears in any recorded body. An apiserver
`Status` message quotes the object that caused the failure, and those objects
carry ServiceAccount tokens — a real one must never be transcribed here.
