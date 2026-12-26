# `http-artifact-upload`

A generic PUT-to-endpoint resolver with a health probe. It covers static
hosts and appliances that accept an authenticated HTTP `PUT`.

- **Desired:** `uploadUrl`, `artifactDigest` (`sha256:<hex>`), `content`,
  optional `contentType`, `healthUrl`, `expectedStatus` (default 200).
  Reconcile refuses when `artifactDigest` is not the sha256 of `content`.
- **Converge:** `GET uploadUrl`; equal digest (`x-hobo-artifact-digest` or a
  quoted ETag) → `noop`; otherwise `PUT`
  with the digest and `x-hobo-resource-owner` headers → `create`/`update`. A create sends
  `If-None-Match: *`, so an endpoint that honours it refuses to overwrite a
  file that appeared after the read; then probe `healthUrl` without
  credentials.
- **Observe:** `digest`, `contentType`, `cacheControl`; retained:
  `lastModified`.
- **Instances:** typed `unsupported` (an arbitrary endpoint cannot be
  enumerated).
- **Ownership:** every upload sends the owner in `x-hobo-resource-owner`, and
  the proof is the value the endpoint returns in the same header on `GET`. An
  endpoint that does not return it, and a file uploaded without it, is proven
  only by the recorded physical id, which is the upload URL. A file with
  neither proof is refused. The header is not a secret; anyone who can write to
  the endpoint can copy it.
- **Manifest:** `httpArtifactUploadManifest(hosts)` — each host exact; mark
  the upload host `credential: true`.

## Runbook

- `RESOLVER_OWNERSHIP_UNPROVEN`: a file already exists at `uploadUrl` and this
  deployment did not record it. Remove the file, or use another URL. On an endpoint that does
  not return `x-hobo-resource-owner`, a first upload whose response was lost or
  whose health probe failed gives the same refusal; configure the endpoint to
  store and return that header.
- `health probe returned N`: the upload succeeded but the site is unhealthy;
  the reconcile is rejected so the promotion does not qualify. Once the site
  is healthy, reconcile again; the stored owner proves the upload.
- `upload endpoint answered 401/403`: the credential resolved where the
  reconciler runs is wrong or expired; rotate it in the credential store.
