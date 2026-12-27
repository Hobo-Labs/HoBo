# HoBo CD source adapters

Install `sourceAdapterFactories` in the CD host's factory overrides to authenticate repository notifications and query external metrics during verification. Webhooks schedule a poll for matching subscriptions. Polls verify the artifact before recording builds.

The exported `webhookReceivers` handle GitHub, GitLab, Bitbucket, Gitea, Forgejo, Harbor, Docker Hub, GHCR, ECR, and Artifact Registry. The core supplies the CloudEvents receiver. Each named receiver resolves its credential at `webhook/<receiver>` with scope `cd:source:nudge`.

Use `healthSourceIds` with the verification query's `sourceRef` to select Prometheus, Datadog, New Relic, or CloudWatch. Older numbered source fields continue to select the same adapters. The CLI installs the shipped adapters for both CD and CI relay.

CloudWatch metric dimensions are read from entries, so a dimension named `__proto__` is sent like any other.

## Release signal readers

A monitoring host reads one release's signals with three functions. Each sends one bounded GET through the injected `HttpTransport` (5 s, 1 MiB) and returns an `Outcome`, so an unavailable backend is a refusal and never an empty result.

| Function | Backend | Request | Returns |
|---|---|---|---|
| `readPrometheusMinute` | Prometheus HTTP API | `GET /api/v1/query` at the end of one UTC minute | The value at that minute, or `undefined` when no series matches or the value is not finite (`0/0` is `NaN`) |
| `readJaegerSpans` | Jaeger 2, API v3 | `GET /api/v3/traces` for one service and start-time window | Span identifiers, service, times and status |
| `readLokiRecords` | Loki 3 | `GET /loki/api/v1/query_range` | A record digest, trace and span identifiers, time and severity |

The endpoint is `https`, or `http` on loopback, and carries no userinfo or query. The host supplies resolved credential headers. Give the transport the redirect refusal of `createBoundedFetchTransport`.

- A Prometheus query selects one series. More than one, a partial answer (`warnings`) or a sample from another time is refused. Prometheus answers an instant query with a sample up to five minutes old, so write the query over a `[1m]` range.
- A Loki answer with `warnings` is partial and refused too. A record is an
  `error` or `warn` when its severity number, severity text or detected level
  says so, and `info` otherwise.
- `full` is true when a trace or log answer reached the limit, so the backend may hold more. Do not treat such an answer as complete.
- Log text, span names and attributes never leave the reader. A record without a trace and span identifier is only counted in `untraced`.
- Jaeger 1 has no v3 trace search on the query port and is refused. Jaeger answers a search without matches with 404 and `No traces found`, which reads as no spans.

`data-models/signals.cue` states each response shape and generates its parser. `test/contracts/signal-readers.pact.test.ts` holds the consumer contracts. They were checked by hand on 2026-12-26 against Prometheus, Jaeger 2.23 and Loki in Docker; no provider verifies them.

## Testing

`pnpm --filter @hobo/cd-source-adapters test` runs the suite. The Vitest config finds
the shared SQLite provider setup (`test/setup/install-sqlite-provider.ts`)
through `repoPath` from `@hobo/repo-root`, so the path holds wherever the
package sits in the workspace.

The suites take their source and verification doubles from
`@hobo/cd-core/testing/sources` and `@hobo/cd-core/testing/verification`, and
the JSON helpers from `@hobo/cd-core/sources`, all through the declared
dependency, never through a relative path into another package.

The package `typecheck` covers the TypeScript files under `test/` and `contracts/`.
