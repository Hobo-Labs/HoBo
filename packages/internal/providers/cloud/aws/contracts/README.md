# AWS provider contracts

| Pact | Consumer → provider | Exercised by |
|---|---|---|
| `provider-aws-lambda-hosting.pact.json` | `HoboAwsLambdaHosting` → `AwsLambdaApi` | `test/lambda-hosting.test.ts` |

`provider-aws-lambda-hosting.pact.json` is a hand-authored pact. It records
the Signature Version 4 requests that the Lambda container-image hosting
resolver and the numbered-version release steps send, and the answers the
AWS Lambda API reference documents. Those answers include GetFunction,
CreateFunction, PutFunctionConcurrency, UpdateFunctionCode, DeleteFunction,
ListVersionsByFunction, PublishVersion, GetAlias, UpdateAlias, and the
`ResourceNotFoundException`, `TooManyRequestsException` and
`PreconditionFailedException` errors. The pact metadata lists the reference
pages. The account, role, image digests, revisions and access key are
synthetic. No provider has verified this pact, and it is not captured traffic.

The tests replay this pact through `pactBackedTransport` from
`@hobo/testing-core`. Each test uses a `PactLifecycle` that names which
recorded interaction answers each request in each state. For example, a
function is absent before its create, has no reserved concurrency after the
create, and is pinned once the concurrency is set. The alias traffic test
moves through one state per alias revision, from `a1` to `a5`, and advances
after each accepted `UpdateAlias`. After every test the suite asserts two
things: no request went unmatched, and every request carried the recorded
path, signed `host` and `x-amz-date` headers and body.
`test/support/pact-lambda.ts` holds the loader, the phase switch and that
check.

Some tests keep an inline answer because no documented API produces it:

- The malformed `Code` and `Concurrency` objects are answered inline.
- A lost create acknowledgement and a lost publish reply are transport
  errors raised after the recorded interaction has answered.
