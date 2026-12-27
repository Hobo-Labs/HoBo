# `@hobo/cd-gitops`

A `PublisherPort` (frozen in `@hobo/cd-core`) for Camps in **publisher** reconciler
mode (ADR-0182: D14). It renders a Set as an **Argo CD `Application`**
or a **Flux `Kustomization`**, commits it through a Git host's HTTP API
(**GitHub, GitLab, Gitea/Forgejo, Bitbucket Cloud**), and reports convergence
only from the engine's own status API.

Vendor vocabulary lives here, outside the neutral `@hobo/cd-core` core (I11). The
Broker names a publisher target. A `PublisherRegistry` resolves that name to the configured publisher. `createPublisherRegistry` throws `gitops-publisher-duplicate` when two different publishers share one name; the same publisher listed twice is registered once.

## Layout written to Git

```
<path_prefix>/camp-<camp>/argo-cd.application.json     (or flux.kustomization.json)
<path_prefix>/camp-<camp>/manifests/hobo-set.configmap.json
```

- The engine document points the engine at `manifests/`.
- `hobo-set.configmap.json` carries the Set record and its canonical,
  secret-free resolved set (`set.json`, `resolved.json`). The file is ≤ 900 KiB.
- Bytes are stable: sorted keys, two-space indent, trailing newline, names
  derived from the Camp id only (DNS-1123, hashed when unsafe). Golden files:
  `test/golden/*.golden`.
- Keys from the resolved set are copied as data into null-prototype objects, so
  names such as `__proto__` and `constructor` keep their values in the output.
- Operators bootstrap **one** root app (Argo CD app-of-apps) or root Flux
  `Kustomization` over `<path_prefix>`. HoBo leaves syncing to the engine
  unless `triggerSync` is set (Argo CD only).
- `yaml-scalar` updates write a key or string value as a plain scalar only when
  it is a simple name; anything else (a colon, `#`, a reserved word, any
  non-ASCII) is written by `quoteYamlString` from `@hobo/core/source-literals`
  as a double-quoted scalar, so a key path cannot add structure to the file.

## Architecture

- **Parse, don't validate.** Configuration crosses one parser
  (`parsePublisherConfig`) into the branded derived type `PublisherConfig`,
  built from the generated `GitopsPublisherRecord` with every `gitops.cue`
  constraint applied; host and engine responses are read through narrow
  parsers that refuse a body they cannot read (`gitops-host-response-invalid`).
- **Commands, events, actors.** The publisher is a stateless adapter driven by
  the `CampReconciler` actor in publisher mode: the actor holds the Camp's
  lease, issues the publish command, and appends the resulting
  `deployment.StatusObserved` / `deployment.Converged` events to the
  event store. The publisher itself appends no event and keeps no snapshot or read
  store; Git is an external projection of the journal (a materialized view
  the engine pulls), and convergence is read back from the engine, never
  assumed. Replaying the journal re-renders byte-identical documents, and a
  repeat publish of the same Set is a no-op.

## Publish and observe

| Step | Behaviour |
|---|---|
| publish | Render → read branch head → read each document at the head → if all bytes equal, return the head (idempotent, no commit) → else one commit with every changed file on top of the head. If the branch moved (`gitops-host-conflict`), re-read and retry once. |
| observe | Argo CD: `GET /api/v1/applications/<name>?appNamespace=<ns>&project=<project>`. Without the project, Argo CD answers 403 for an application that does not exist. An application named by `engineTarget` is read without it, because it can belong to another project. Flux: `GET /apis/kustomize.toolkit.fluxcd.io/v1/namespaces/<ns>/kustomizations/<name>`. |
| CONVERGED | Argo CD `sync.status=Synced`, `sync.revision` = the published commit, `health=Healthy`. Flux `lastAppliedRevision` ends with the published commit, `Ready=True`, `observedGeneration ≥ generation`. |
| BLOCKED | The engine applied or attempted the published revision and reports it `Degraded`/`Failed` (`gitops-engine-degraded`), or a credential is missing. |
| CONVERGING | Anything else, including a 404 (`gitops-engine-not-found`) or an unreadable status (`gitops-engine-unobservable`). A commit alone never counts (I5). |

Git host calls:

| Host | head | read | commit |
|---|---|---|---|
| GitHub | `GET /repos/{o}/{r}/git/ref/heads/{b}` | `GET …/contents/{path}?ref=` | Git Data API: commit → tree (inline) → commit → `PATCH refs` (`force: false`) |
| GitLab | `GET /projects/{id}/repository/branches/{b}` | `GET …/files/{path}?ref=` | `POST …/commits`, each update guarded by the file's `last_commit_id` |
| Gitea / Forgejo | `GET /repos/{o}/{r}/branches/{b}` | `GET …/contents/{path}?ref=` | `POST …/contents` (ChangeFiles, blob `sha` on update) |
| Bitbucket Cloud | `GET /repositories/{w}/{r}/refs/branches/{b}` | `GET …/src/{sha}/{path}` | `POST …/src` (form, `parents` guard), hash from `Location` |

Credentials: `CredentialResolver.resolve(ref, "cd.gitops.git" | "cd.gitops.engine")`
must return `{ token }`. An answer without a token is
`gitops-credential-missing`. A resolver that throws is
`gitops-credential-unavailable`, which is retried; its message is dropped. They are resolved per call, sent only as an
`Authorization` header, and never recorded.

## Publisher realizer

`createPublisherRealizer({ publisherFor })` is the `Realizer` that a
publisher-mode `CampReconciler` drives. `publisherFor` returns the publisher of
each Camp; a Camp without one is BLOCKED (`gitops-publisher-unknown`).

- `converge` publishes the Set, then observes the engine at the published
  revision.
- `observe` never writes, and never asks the engine to sync. A sync request
  that Argo CD cannot take yet is asked again on the next pass. `observe` checks the last revision it published for the
  Camp. Without one, or while the engine is elsewhere, it asks the publisher
  which revision holds the Set now (`published`). A restart, or another Camp's
  commit on the same branch, therefore does not lose the revision.
- A Set that was published and is no longer on the branch is `DRIFTED`
  (`driftKind` `modified`), so the drift policy decides whether to publish it
  again.
- A refusal is BLOCKED with its typed reason. A Git host outage or rate limit
  (`gitops-host-unavailable`), a lost race (`gitops-host-conflict`) or a silent
  credential store (`gitops-credential-unavailable`) stays CONVERGING and is
  retried, because a rollout rolls back a BLOCKED Camp.
- A departing Camp keeps its directory in Git and its engine application.
  Remove both by hand.
- What was published is remembered in memory. After a restart, a Set that
  is missing from Git is published again without asking the drift policy.

## Configuration (`hobo.cd-gitops.publisher/v1`)

Protobuf `data-models/gitops.proto`, constraints `data-models/gitops.cue`,
parsed by `parsePublisherConfig` into the branded `PublisherConfig`. Defaults:
Argo CD namespace `argocd`, project `default`, destination
`https://kubernetes.default.svc` / `hobo-system`; Flux namespace
`flux-system`, source `GitRepository/hobo`, interval `1m`. `autoSync` is on
unless the record sets it to `false`; then someone has to sync the engine, or
the Camp stays CONVERGING.

## Metrics (through `TelemetrySink`)

| Metric | Attributes |
|---|---|
| `hobo.cd.gitops.publishes` (counter) | `hobo.gitops.engine`, `hobo.gitops.host`, `outcome` (`committed`, `unchanged`, `pull-request`, or a failure code) |
| `hobo.cd.gitops.observations` (counter) | `hobo.gitops.engine`, `hobo.gitops.host`, `status` |

## Proof

`pnpm --filter @hobo/cd-gitops test` runs the unit and contract suites
with Node loading the installed Alchemy modules directly.

- Unit: `test/render.test.ts` (byte-stable goldens), `test/publisher.test.ts`
  (idempotency, conflict retry, typed refusals, convergence only on
  observation, named publisher registry, config parsing),
  `test/realizer.test.ts` (publish once, restart, shared branch, drift, refused
  credential, outage).
- PACT (`contracts/pacts/cd_gitops_*.pact.json`, consumer
  `HoboCdGitopsPublisher`): GitHub, GitLab, Gitea/Forgejo, Bitbucket first
  publish; Argo CD and Flux converged / converging / blocked / missing.
  These are hand-authored consumer pacts, not provider-verified traffic.
- Pull request delivery (`test/pull-request.test.ts`): open, merge, sync,
  converge, rollback, a closed pull request and an interrupted publish are
  served from `cd_gitops_pull_flow_github.pact.json` and
  `cd_gitops_pull_flow_argocd.pact.json` through
  `pactBackedTransport`. `test/support/pull-request-world.ts` names the
  interaction that answers each read in each state. After each test every world
  must report no unmatched calls and no fidelity violations.
- Git host and Argo CD selector clients (`test/pull-request.test.ts`, consumer
  `HoboCdGitopsPullFlow`): branch creation, pull request open, merge, lookup by
  branch and observation on each host, and Argo CD label-selector observation with sync,
  are served through `pactBackedTransport` from the hand-authored pacts
  `cd_gitops_pr_github.pact.json`, `cd_gitops_pr_gitlab.pact.json`,
  `cd_gitops_pr_gitea.pact.json`, `cd_gitops_pr_bitbucket.pact.json` and
  `cd_gitops_argocd_selector.pact.json`. Each pact's `metadata.provenance`
  cites the provider documentation it was written from. No provider has
  verified these pacts. A call that carries a token the pact does not record
  is reported as a header-mismatch fidelity violation.

## Runbook

| Symptom | Code | Action |
|---|---|---|
| Publisher refuses to load | `gitops-config-invalid` | Fix the named field (https URLs, `owner/name`, branch, relative prefix, DNS-1123 namespaces). |
| Every publish refused before any call | `gitops-credential-missing` | Store `{ token }` under `repository.credential_ref` (and `endpoint.credential_ref` for observation). |
| Camp stuck CONVERGING with `gitops-credential-unavailable` | — | The credential store did not answer. Check the store and its sign-in; the next pass reads it again. |
| `outcome=gitops-host-auth-failed` | `gitops-host-auth-failed` | Token lacks contents write, or branch protection blocks the publisher. Grant it or use a dedicated branch. |
| `outcome=gitops-host-not-found` | `gitops-host-not-found` | Create the branch or fix `repository`/`branch`/`api_base_url`. |
| `outcome=gitops-host-conflict` repeatedly | `gitops-host-conflict` | Another writer shares the branch/prefix. Give HoBo its own branch or `path_prefix`. |
| `outcome=gitops-host-refused` | `gitops-host-refused` | The host refused the commit although the branch did not move, usually because of a branch rule. Allow the publisher to push, or give it its own branch. |
| `outcome=gitops-host-unavailable` | `gitops-host-unavailable` | Host outage or rate limit; nothing was committed. The reconciler retries next pass. |
| Camp stuck CONVERGING with `gitops-engine-not-found` | — | Bootstrap the root app / root Kustomization over `path_prefix`. |
| Camp stuck CONVERGING with `gitops-engine-unobservable` | — | Check `endpoint.api_base_url`, the engine token (`get` on applications or kustomizations) and network reach. |
| Camp stuck CONVERGING with `gitops-pull-request-open` | — | Review and merge the linked pull request. |
| Camp BLOCKED with `gitops-pull-request-closed` | — | Reopen and merge it, or promote again to open a new one. |
| Camp BLOCKED with `gitops-engine-degraded` | — | Read the engine's conditions; roll back through HoBo (`hobo cd rollback`), never by editing Git by hand. |
| Camp stuck CONVERGING, or DRIFTED, with `gitops-set-not-published` | — | The branch does not hold the Set. A managed Camp publishes it on the next pass. If it comes back, stop the other writer of `path_prefix`. |
| `gitops-set-too-large` | — | Rendered ConfigMap file > 900 KiB: split the Bindle or use an agent reconciler for that Camp. |

## Publisher options

`createGitopsPublisher` commits the rendered Set to the branch by default.
These options change that:

| Option | What it does |
|---|---|
| `pullRequests: { branchPrefix }` | Delivers each Set through its own pull request or merge request instead of a direct commit. |
| `changesFor(set)` | Commits these `files` and typed `updates` (`json-path`, `yaml-scalar`, `kustomize-image`) instead of the rendered Set. |
| `engineTarget(set)` | Observes this application, or every Argo CD application matching a label `selector`, instead of the rendered one. |
| `triggerSync` | Asks Argo CD to sync an application that has not reached the revision, then reads its status again. Not used on the rendered application while `autoSync` is on, because Argo CD then refuses a sync to a given commit. |

With `pullRequests`:

- The branch is `<branchPrefix>/<camp>/<set>`. Publishing again finds the
  existing pull request, or finishes one that was interrupted after its branch
  was pushed.
- The Camp stays CONVERGING (`gitops-pull-request-open`) until the merge. The
  engine must then report the merge commit.
- A pull request closed without merging makes the Camp BLOCKED
  (`gitops-pull-request-closed`). Promoting again creates a new Set, and so a
  new pull request.
- Rolling back publishes the earlier build as a new Set, so it also goes
  through a pull request.
- Only pull requests from the publisher's own repository into its configured
  branch count. One from a fork is ignored.

## Testing

Vitest lets Node load compiled workspace dependencies directly through the shared
`builtWorkspaceModule` rule. Vite still transforms test files and source.
Changes to the shared config or its home setup files select the full GitOps suite.

`pnpm --filter @hobo/cd-gitops test` runs the suite. The Vitest config finds
the shared SQLite provider setup (`test/setup/install-sqlite-provider.ts`)
through `repoPath` from `@hobo/repo-root`, so the path holds wherever the
package sits in the workspace.

The package `typecheck` covers the TypeScript files under `test/` and `contracts/`.
