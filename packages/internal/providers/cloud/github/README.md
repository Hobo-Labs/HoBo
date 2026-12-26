# @hobo/cloud-github

The GitHub provider reads release assets and publishes GitHub Pages sites.
The Pages realizer deploys a static-site tree build to one repository
through the existing `ResourceResolver` port of `@hobo/core`. No
provider port methods are added, no SDK is used, no git binary runs and no
shell resolver runs (decision R2): every call is an HTTPS request to the
GitHub REST API through the host's `HttpTransport`, wrapped in
`guardTransport` pinned to the bound API host and its `/repos/` subtree.

| Export | What it does |
|---|---|
| `githubResolverRegistry(options)` / `createGithubPagesResolvers(options)` | The resolver registry with the one product `github.pages-site/v1`. |
| `GITHUB_PAGES_TRAFFIC_ROUTING_PROFILE`, `GITHUB_PAGES_TRAFFIC_ROUTING_ABSENT` | Provider `github`, no offering, no fallback; every TrafficRouting offering declared absent with its reason. |
| `GithubPagesRefusal`, `GITHUB_PAGES_REFUSAL_REASONS` | The typed refusal: a core `ResolverError` plus a closed `reason`. |
| `githubProductRefusal(productId)` | The typed `RESOLVER_PRODUCT_UNSUPPORTED` refusal for any other product. |
| `parseStaticSiteTree`, `loadSiteContent`, `gitBlobSha`, `gitTreeSha`, `parseGithubApiBinding` | The parse boundaries and the local git object-id computation, exported for hosts and tests. |

## Reading release assets

`createGithubReleaseSource` binds a repository ID and a HoBo GitHub App
installation ID. The trusted host resolves its `github-app://owner/repo`
locator through the owner session for each authenticated request. Supply the
installation ID, locator, contents permission and short-lived credential from
that session and an egress-controlled fetch implementation. No credentials
are accepted from release metadata.

- `list()` returns uploaded assets. Drafts and prereleases require explicit
  opt-in at binding. IDs in the result are decimal strings.
- `select({ releaseId, assetId })` returns a digest pin. A tag, exact name
  or single-star glob may filter discovery. Ambiguous matches are refused.
  Mutable releases, drafts and assets without a published digest require
  independent evidence from the trusted verifier. Its reference and subject
  digest must be SHA-256 digests. The pin alone does not certify publisher trust.
- `stream(pin, staging, signal)` checks the same release and asset again.
  Supply a private staging sink that publishes only on close and discards
  partial content on abort. Verification covers the byte count and SHA-256
  digest with a 512 MiB maximum. A temporary absence raises `SOURCE_PENDING`.
  Retry the original pin and respect `retryAfterMs` when present.

`test/release-assets.test.ts` drives the reader through
`pactBackedTransport` over the hand-authored
`contracts/provider-github-releases.pact.json` (consumer
`HoBoCdReleaseSource`, provider `GitHubRestApi`). No provider has verified
this pact. It is written from GitHub's REST documentation for repositories,
releases, release assets, pagination and rate limits, and a `PactLifecycle`
selects which recorded answer each scenario reads: a mutable release, a
digestless or oversized asset, a replaced upload, a newer release in the
list, or a rate-limited binary request. Every world must end with no
unmatched call and no fidelity violation, and a request carrying a token the
pact does not record is reported as a header mismatch. Inline doubles remain
only for answers GitHub does not document: an expired signed-URL 403 from the
download host, a foreign or plain-HTTP redirect, a bodiless 404 or 429 with
`retry-after`, truncated, altered or misdeclared bytes, a transport throw and
a body read cancelled mid-stream.

## Pages binding

The host binds everything a plan must not choose:

```ts
githubResolverRegistry({
	api: { kind: "github.com" },        // | { kind: "ghes", origin: "https://ghe.example.com" }
	resolveCredential,                  // the CredentialResolver: credentialRef -> GitHub token
	artifacts,                          // the artifact store (structurally ArtifactStore.get from @hobo/cd-core)
	resolveDeploymentOidcToken,         // optional; pages-deployment mode only (the workflow's OIDC token)
});
```

## The build

A Pages build is a **tree index** blob (the build's `artifactDigest`) plus
one blob per file, all in the artifact store and addressed by sha256:

```json
{ "contract": "hobo.static-site-tree/v1",
  "files": [ { "path": "index.html", "digest": "sha256:…", "size": 512, "executable": false } ] }
```

A pages-deployment build's index also carries `"pagesArtifactDigest":
"sha256:…"`, the digest of the Actions Pages artifact the build workflow
uploaded from the same tree. That binds the artifact GitHub would serve to the
Build digest: the realizer cannot download the artifact through the REST API
(its zip redirects off the API host the transport guard pins), so the build
records the binding and the realizer checks it.

Paths are relative and `/`-separated; an empty, `.`, `..`, `.git` or
control-character segment, a duplicate and a path that is both a file and a
directory are refused. At most 20 000 files, 100 MB per file (the Git Data API
blob limit) and 1 GB in total (the Pages site limit). From the file bytes the
realizer computes the git blob ids and the git tree id **locally**, exactly as
`git write-tree` would — that tree id is the desired state, known before
anything is uploaded. Files are read one at a time and no bytes are kept: the
computed ids are cached per build digest (32 digests per resolver), so
steady-state passes and `read()` read nothing from the artifact store, and a
publish re-reads (and re-checks) only the blobs it uploads.

Desired state (`ResolveRequest.desired`, `GithubPagesSiteDesired` in
`data-models/`):

| Key | Meaning |
|---|---|
| `owner`, `repo` | The repository; the physical id is `owner/repo`. |
| `publishMode` | `branch` or `pages-deployment` — declared, never inferred. |
| `artifactDigest` | `sha256:` digest of the tree index. |
| `artifactCoordinate` | Optional `store://<backend>/<digest>`; must name the same digest. |
| `branch`, `path` | Branch mode: the publishing branch and `/` or `/docs`. |
| `actionsArtifactId`, `actionsArtifactDigest` | Pages-deployment mode: the Pages artifact the workflow uploaded. |
| `commitMessage` | Directive: the branch-publish commit message. |
| `onDelete` | Directive: `unpublish` (default) or `retain`. |

## Behavior

- **Observe.** `GET /repos/{o}/{r}` (visibility and `permissions.push`),
  `GET /pages` (enabled, `build_type`, `source`), and per mode:
  - branch: `GET git/ref/heads/{branch}` → `GET git/commits/{sha}` (and
    `GET git/trees/{root}` for `/docs`) for the **published tree id**, and
    `GET pages/builds/latest` for the build of the head commit;
  - pages-deployment: `GET actions/artifacts/{id}` (exists, not expired,
    digest matches and is the one the tree index binds),
    `GET pages/deployments/{tree}` — GitHub accepts the build version as the
    deployment id — for the deployment of the build's tree, and
    `GET deployments?environment=github-pages` with
    `GET deployments/{id}/statuses?per_page=1` for what is **live**: the
    newest environment deployment whose latest status is `success`. Nothing
    is read from the caller's recorded outputs.
- **Converge, branch mode (compare-and-swap).** If the published tree id
  differs from the build's: list the published tree recursively and upload
  only the blobs it lacks (`POST git/blobs`, base64; each returned id must be
  the locally computed one), create the site tree (`POST git/trees` from flat
  paths; its id must equal the local tree id), graft it under `docs/` with
  `base_tree` when publishing from `/docs`, create a commit whose only parent
  is the observed head (`POST git/commits`), and move the ref with
  `PATCH git/refs/heads/{branch}` `force: false` — or `POST git/refs` when the
  branch is absent. GitHub has no update-if-old-sha: `force: false` refuses
  only non-fast-forwards, and a writer that **rewinds** the branch to an
  ancestor of the observed head would let the new commit fast-forward and
  silently restore what the rewind dropped. So the head is re-read
  immediately before the `PATCH` and the pass refuses if it moved; a `422`
  "not a fast forward" is refused the same way. The residual window is that
  re-read to the `PATCH`, which GitHub offers no way to close. A pass that
  pushed nothing and finds no build of the head asks for one
  (`POST pages/builds`).
- **Converge, pages-deployment mode.** The REST API has **no artifact
  upload** — that is the Actions runtime service, reachable only inside a
  workflow run, with binary bodies the string-bodied `HttpTransport` cannot
  carry. So the build workflow uploads the artifact
  (`actions/upload-pages-artifact`) and records its id and digest on the
  build; the realizer verifies it and calls `POST pages/deployments` with
  the local tree id as `pages_build_version` and the workflow's OIDC token —
  only when GitHub shows no deployment of that tree, a retryable failure
  (`deployment_failed`, `_cancelled`, `_attempt_error`, `_lost`), or a
  `succeed` deployment that another deployment has since replaced as live. A
  deployment of the tree still in flight is observed, not repeated, whether or
  not the caller kept the last outcome. After a `POST`, the status read is of
  the deployment id that `POST` returned, never of the build version, which an
  earlier deployment of the same tree also carries. A status GitHub does not
  show is reported `null`, never assumed.
- **Converged only when observed (I5).** `ready` is true only when the
  published tree id equals the build's **and** the latest Pages build is
  `built` for that head commit (branch), or the live github-pages deployment
  carries the build's tree id as its build version and the Pages deployment
  of that tree is `succeed` (pages-deployment; `pagesLiveBuildVersion` reports
  what is live, so a later foreign deployment reads as not converged and the
  next reconcile of a recorded site redeploys). Until then outcomes carry
  `lifecycleStatus: "building"` (content confirmed) or `"pending"`.
- **Ambiguous outcomes.** A lost reply, a timeout or a 5xx is resolved by
  observing: a lost blob reply by `GET git/blobs/{sha}`; a lost ref update by
  re-reading the branch — if its head is the commit that was sent it
  converged, if the head moved elsewhere it is a non-fast-forward, otherwise
  the pass is refused as "not observable" and the next pass republishes.
- **Idempotent by digest.** A branch this deployment published that already
  holds the build tree is taken as it is (`adopt`, or `noop` when the ref is
  pinned) with zero writes; an update uploads only new blobs.
- **Ownership.** See "Which sites HoBo changes" below.
- **Delete.** `unpublish`: `DELETE /pages`, confirmed by `GET /pages` → 404;
  the branch and its history are kept. Nothing is deleted when Pages now
  publishes from another source or serves nothing HoBo published. In
  `pages-deployment` mode it is refused unless every live or unfinished
  deployment carries the build version of the declared build. `retain`: no
  call, the site stays up.
- **Credentials (I9).** `credentialRef` resolves through the host. No token
  reaches an outcome, an error, a record or a log; GitHub error bodies are
  never quoted. The token needs `contents: write` (branch mode) and
  `pages: write` (builds, deployments, unpublish).
- **Traffic.** Provider `github`, no offering, no fallback: a Pages site serves one
  tree per repository and publishing replaces it atomically.

Honest limits: the branch compare-and-swap has the re-read-to-`PATCH` window
above; the live deployment is found among the newest 30 github-pages
environment deployments, and its `sha` is assumed to be the
`pages_build_version` it was created with (as GitHub documents for Pages
deployment ids) — neither is provider-verified, since the pact is
hand-authored from GitHub's REST API documentation; the realizer never reconfigures the Pages source (a
mismatch is a refusal, not a repair).

## Which sites HoBo changes

The realizer changes or unpublishes only content this deployment
(`request.owner`) published, and otherwise refuses with
`RESOLVER_OWNERSHIP_UNPROVEN` before any write. `read` refuses the same way
when the request names an owner and only observes when it does not.

| Mode | Proof |
|---|---|
| `branch`, path `/` | The branch head's commit message ends with the trailer `HoBo-Owner: <mark>`, which every commit the realizer creates carries. An absent branch is created with `POST git/refs`, which GitHub refuses if the branch appeared meanwhile. |
| `branch`, path `/docs` | The newest commit that changed `docs` (`GET commits?sha={head}&path=docs`) carries the trailer. Commits to other files do not matter. An existing branch without `docs` carries no such commit, so it needs the recorded physical id or an import before `docs` is added beside its files. A `docs` that is not a folder is refused. |
| `pages-deployment` | The recorded physical id. A site is deployed to without a record only when no github-pages deployment is live or unfinished. Any latest status except `inactive`, `failure` and `error` counts as unfinished, and so does a deployment without a status. |

What follows from this:

- A publishing branch that existed before HoBo is refused, and so is one HoBo
  published before the trailer existed. To hand it over, add a commit that ends
  with the trailer the refusal names, for example
  `git commit --allow-empty -m "Hand over to HoBo" -m "HoBo-Owner: <mark>"`.
  In `/docs` mode that commit must change a file under `docs`.
- The operator can instead hand a target over with the request's `imports`;
  desired state cannot. A branch is named `<owner>/<repo>#<branch>`, such as
  `acme/site#gh-pages`, and a `pages-deployment` site `<owner>/<repo>`. A bare
  branch name does not match, and a refusal names the entry to add. GitHub
  ignores case in owner and repository names, so HoBo does too; the branch must
  match exactly. A branch that carries another owner's trailer is refused all
  the same.
- The recorded physical id is `<owner>/<repo>` and names no branch. It therefore
  also proves a `/docs` branch without `docs` after a recorded site moves there.
- A commit by anyone else on top of HoBo's content stops the next pass. This
  includes the `CNAME` commit GitHub adds when a custom domain is set.
- In `pages-deployment` mode a deployment whose reply was lost before its id was
  recorded is refused on retry until the site is imported. `pages_build_version`
  is a free-form string that HoBo chooses and could name the owner, but the
  [REST documentation](https://docs.github.com/en/rest/pages/pages) (checked
  2026-12-26) describes it only as a request parameter. No response is
  documented to return it, so HoBo does not rely on it as proof.
- Once the id is recorded, `reconcile` replaces a later deployment by another
  workflow, because GitHub does not show whose it is. `delete` does not unpublish
  one. After a build changes, `delete` with the new build is refused until that
  build is live.
- A request without an owner is proven only by its recorded physical id, and its
  commits carry no trailer.

## Architecture notes

- **Parse, don't validate.** The API binding, the request, the tree index and
  the file blobs each cross one parse boundary and come out as a derived type
  (`GithubApiTarget`, the internal target, `StaticSiteTree`, `SiteContent`);
  nothing downstream re-checks a raw value.
- **Command/event placement.** This package is a pure resolver: it issues no
  commands, appends no events and owns no actor, event store, projection,
  materialized view, snapshot or read store. The CD reconciler (the per-Camp
  actor in `@hobo/cd-core`) owns the command (converge Set), appends the resulting
  events to its durable event store and folds them into its status read
  store; GitHub is the only state this package reads, so recovery needs no
  snapshot.
- **Contracts and data models.** `contracts/provider-github-pages.pact.json`
  (consumer `HoBoCdReconciler`, provider `GitHubRestApi`) is hand-authored
  from the GitHub REST API documentation each interaction links, not
  provider-verified, and `test/contract.test.ts` checks it in both directions
  — status, GitHub's response headers and error bodies. It records
  every refusal the realizer types (401 bad credentials, 404 invisible
  repository, primary and secondary rate-limit 403s, a 403 without
  `contents: write`, 404 Pages disabled, 422 non-fast-forward), and each is
  replayed from the pact into the resolver to prove its typed reason; `data-models/provider_github.proto` and `provider_github.cue` are
  vetted against real reconcile records by `test/surface.test.ts`.

## Tests

`pnpm --filter @hobo/cloud-github test` runs offline. The shared
ownership suite and the cases beside it are in
`test/resource-ownership.test.ts`. The test world
(`test/support/world.ts`, exported to other tests as
`@hobo/cloud-github/testing/world`) replays `contracts/provider-github-pages.pact.json`
through `pactBackedTransport`, so every response body comes from the pact,
and each test ends by asserting that no request went unmatched and none broke
the contract; the release asset tests replay
`contracts/provider-github-releases.pact.json` the same way, as "Reading
release assets" describes. The pact's git object ids are the ones
`git hash-object` and `git mktree` give for the fixture files. The static-site
build fixtures (`siteBuild`, `SITE_V1`, `SITE_V2`, `RELEASE_SITE`,
`SITE_DEPLOY` and `digestOf`) are the `@hobo/cloud-github/testing` entry, so
another package's tests import them by name; the test world re-exports them. The CUE lane resolves the pinned `cue`
v0.18.0 through `cueBinary()` from `@hobo/repo-root` and fails without it.
The live lane is `apps/cli/test/live-github-pages.test.ts` in `@hobo/cli`: it
reads with an installation token of HoBo's GitHub App, minted through the
owner's CI store session (`github-app://<owner>/<repo>`), never with a token
from the environment. It is read-only and skips visibly until HoBo MCP's
`choose_secret_store` has established that session and
`HOBO_GITHUB_PAGES_LIVE_OWNER`, `HOBO_GITHUB_PAGES_LIVE_REPO` and
`HOBO_GITHUB_PAGES_LIVE_BRANCH` name the site.

The package `typecheck` covers every file under `test/`.

## Runbook

| Symptom | Meaning | Action |
|---|---|---|
| `github-pages-disabled` | `GET /pages` is 404: Pages is off for the repository. | Enable Pages in the repository settings with the source the resource declares, then reconcile. |
| `github-pages-source-mismatch` | Pages publishes from another branch/path, or from Actions while the mode is `branch` (or the reverse). | Change the Pages source to match, or change `publishMode`/`branch`/`path`. The realizer never repoints Pages. |
| `github-permission-missing` | The repository is invisible to the token (404), `permissions.push` is false, or GitHub answered 403 (including branch protection; `x-accepted-github-permissions` names what it wanted). | Grant the token `contents: write` and `pages: write` on the repository; allow it past branch protection on the Pages branch. |
| `github-credential-rejected` (`RESOLVER_CREDENTIAL_MISSING`) | GitHub answered 401. | Re-issue the token behind the credentialRef. |
| `github-rate-limited` | 403 with `x-ratelimit-remaining: 0` (primary) or `retry-after` (secondary), or 429. | Wait for the reset and reconcile; nothing was changed by the refused call. Large first publishes upload one blob per file. |
| `github-ref-not-fast-forward` | Another writer moved (or rewound) the Pages branch between observe and update, or GitHub answered 422 "not a fast forward"; the update was not forced. | Find and stop the other writer, then reconcile: the next pass publishes on top of the new head if that head is still HoBo's. |
| `RESOLVER_OWNERSHIP_UNPROVEN` | The branch, folder or live site was not published by this deployment, or someone else committed on top. Nothing was changed. | Publish from another branch, or hand it over as "Which sites HoBo changes" describes. |
| `github-pages-build-errored` | The Pages build of the published head errored. | Read the error under Settings → Pages (or the Actions tab), fix the site and record a new build. |
| `github-pages-deployment-failed` | The deployment failed on its content (`deployment_content_failed`). | Fix the site and record a new build; transient failures are redeployed automatically. |
| `github-pages-artifact-unavailable` | Pages-deployment mode has no artifact id, the artifact expired or its digest differs, the build's tree index does not bind it (`pagesArtifactDigest`), or no OIDC token is bound. | Upload with `actions/upload-pages-artifact` and record the id and digest; run the reconcile inside the workflow with `id-token: write`; or use `branch` mode. |
| `github-file-too-large` (`RESOLVER_PRODUCT_UNSUPPORTED`) | A file the branch lacks is over `GITHUB_BLOB_UPLOAD_MAX_BYTES` (40 MiB). Nothing was uploaded. GitHub publishes no limit for creating a blob; it answers 422 "your input was too large to process", and user reports put the limit just above 40 MiB ([atrium #85](https://github.com/jeiang/atrium/issues/85), [fullsend #10287](https://github.com/fullsend-ai/fullsend/issues/10287), checked 2026-12-22). | Split the file or serve it from elsewhere, then record a new build. |
| `github-http-status` | GitHub answered a read or write with a status that has no reason of its own; `httpStatus` names the method and status, such as `POST:422`. | Reconcile again for a 5xx. GitHub can also answer 422 or 404 for an object it has just stored, so each blob, tree, commit and ref write that gets a 422, a 5xx or no reply is sent again after 2, 5, 10 and 20 seconds (`retryDelaysMs`) before this is reported. A 4xx on every pass needs a fix in the request or the site. |
| `github-reply-lost`, "is not observable on GitHub (the reply was lost)" | A write had an ambiguous outcome and GitHub does not show it, or a read failed in transport or returned more than 32 MiB. An uploaded blob is the exception: a reply over the cap shows GitHub stored it, because an absent blob is a short 404. | Reconcile again: blobs and trees are content-addressed, an unreferenced commit is harmless, and the next pass republishes. |
| "GitHub built tree … not the locally computed build tree" | GitHub and the local git object computation disagree. | Do not retry blindly; capture the tree index and file a bug — the realizer refuses rather than publish a tree it cannot predict. |
| Outcome stays `lifecycleStatus: "building"` | Content is published; the Pages build has not finished. | Reconcile again later; a pass with no build of the head requests one. |
| Rollout refused for traffic routing on a Pages Camp | The profile declares no TrafficRouting offering. | Express staged release as separate Pages sites (repositories) per stage instead. |

## Alchemy repositories

`@hobo/cloud-github/alchemy` exposes the GitHub App-only `GitHub` resources and
`declareHoboGitHubRepositoryStack`, which declares a repository with an optional
webhook and branch protection. `createHoboGitHubAppCredentialsLayer` reads the
App private key through an `owner://<NAME>` locator, and
`assertAllowedGitHubResourceKind` refuses Actions secrets, variables and personal
access tokens.
