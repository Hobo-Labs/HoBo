# S3-compatible CD artifact storage

Import `readS3ArtifactSelection` from `@hobo/cd-s3` into a CD host and pass it to `parseCdComposeConfig` as `readArtifactBackend`. The shipped CLI imports it. Set `HOBO_CD_S3_ENDPOINT`, `HOBO_CD_S3_BUCKET`, `HOBO_CD_S3_REGION` and `HOBO_CD_S3_CREDENTIAL_REF` to select shared storage. The endpoint must use HTTPS. The credential resolver supplies the key pair for each request.

To supply dependencies directly, call `createS3ArtifactStore(config, deps)`. It creates the standard CD content-addressed store backed by `createS3Backend`. The adapter supports path-style addressing and Signature Version 4 at any compatible endpoint.

A conditional create protects each digest from concurrent writers. Uploads over 64 MiB use multipart with a conditional completion and abort on failure. The text transport stores base64 and supports objects up to 256 MiB. CD verifies the SHA-256 digest of the original bytes on read. The storage coordinate and blob key formats are unchanged.

## Contract

`contracts/artifacts.pact.json` is a hand-authored pact written from the documented S3 [GetObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html), [ListObjectsV2](https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListObjectsV2.html) and [error](https://docs.aws.amazon.com/AmazonS3/latest/API/ErrorResponses.html) responses. No provider has verified this pact. It records the S3 requests the store and the release source reader issue: conditional create, read, existence check, delete, listing, multipart upload and versioned external reads. Each request carries the exact SigV4 headers the client signs at the fixed test clock. `contracts/artifacts.consumer.test.ts` drives every recorded interaction through `pactBackedTransport` from `@hobo/testing-core`, sequencing absent and present blob states, and requires no unmatched request, no fidelity violation and the recorded request bodies.

`test/store.test.ts` runs the shared cd-core store suite and the backend fault cases against the same pact. Those interactions are signed with temporary credentials (a session token): conditional create, an existing blob, a blob tampered with at rest and its replacement, deletion, a refused put, the start, first part and abort of a multipart upload, and a listing over three pages. `test/store-pact.ts` sequences them with a `PactLifecycle`, starts a fresh world in the tampered state when the suite corrupts a blob, and injects the connection reset and the failed part with `chaosTransport`. The release source reader tests replay the pinned version read, its refused (`AccessDenied`), deleted (`NoSuchVersion`) and redirected (`PermanentRedirect`) answers through a `PactLifecycle`, and the unversioned index reads. A bucket owner the pact does not record is reported as a `header-mismatch` fidelity violation. Responses S3 does not document stay inline: a truncated or looping listing, a listing with keys outside the prefix, a 302 or 206 answer, a drifting version id, an aborted stream and a mismatched content length. Each test requires no unmatched request and no fidelity violation, and the file requires every recorded request to be sent.

`test/store.test.ts` runs the shared artifact store suite from `@hobo/cd-core/testing/artifact-store-suite`, a declared dependency, never through a relative path into another package.

## Operations

| Symptom | Code | Action |
|---|---|---|
| S3 refuses requests | `artifact-backend-rejected` | The credential behind `credentialRef` lacks `s3:GetObject/PutObject/DeleteObject/ListBucket` or multipart permissions, or it expired. Rotate or widen it in the credential resolver; nothing secret is logged. |
| S3 outcome unknown (timeouts, resets) | `artifact-backend-unavailable` "outcome is unknown" | Retry: conditional create makes a repeated put safe. Abandoned multipart uploads are aborted by the store; add a bucket lifecycle rule (`AbortIncompleteMultipartUpload` after 1 day) as a backstop. |
| `artifact-credential-unavailable` | — | The resolver returned no `accessKeyId`/`secretAccessKey` for `credentialRef`. Fix the secret mapping. |
| `artifact-too-large` on S3 | — | Blobs over 256 MiB cannot cross the text `HttpTransport`. Use the filesystem backend for such artifacts or reference them in their registry. |

## Testing

The package `typecheck` covers the TypeScript files under `test/` and `contracts/`.
