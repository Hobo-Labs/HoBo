# R2 origin contract

`pacts/r2-origin.pact.json` is a hand-authored pact for the S3-compatible R2
object operations the client sends: `GetObject`, and `PutObject` conditioned by
`If-None-Match: *` or `If-Match`. No provider has verified this pact. It is
written from Cloudflare's
[R2 S3 API compatibility](https://developers.cloudflare.com/r2/api/s3/api/)
page and the S3
[GetObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html),
[PutObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html),
[conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)
and [error responses](https://docs.aws.amazon.com/AmazonS3/latest/API/ErrorResponses.html)
references. Bodies and ETags are synthetic.

`test/r2-pact.test.ts` and `test/r2-object.test.ts` drive the actual client
through `pactBackedTransport` (`test/support/pact-r2-origin.ts`). Two
`PactLifecycle`s sequence the recorded reads: absent before a create and the
first version after it, then the first version before an update and the second
after it. Every world must end with no unmatched call and no fidelity
violation, and a write with an unrecorded condition is reported as a
`header-mismatch`.

Two faults are injected over the recorded responses because the documented
API does not describe them: a committed write whose response is lost, and a
200 acknowledgment carrying a weak ETag. These tests do not assert that a live
R2 deployment has been verified.
