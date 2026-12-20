# HoBo CD source adapters

Install `sourceAdapterFactories` in the CD host's factory overrides to authenticate repository notifications and query external metrics during verification. Webhooks schedule a poll for matching subscriptions. Polls verify the artifact before recording Freight.

The exported `webhookReceivers` handle GitHub, GitLab, Bitbucket, Gitea, Forgejo, Harbor, Docker Hub, GHCR, ECR, and Artifact Registry. The core supplies the CloudEvents receiver. Each named receiver resolves its credential at `webhook/<receiver>` with scope `cd:source:nudge`.

Use `healthSourceIds` with the verification query's `sourceRef` to select Prometheus, Datadog, New Relic, or CloudWatch. Older numbered source fields continue to select the same adapters. The CLI installs the shipped adapters for both CD and CI relay.

CloudWatch metric dimensions are read from entries, so a dimension named `__proto__` is sent like any other.

## Testing

`pnpm --filter @hobo/cd-source-adapters test` runs the suite. The Vitest config finds
the shared SQLite provider setup (`test/setup/install-sqlite-provider.ts`)
through `repoPath` from `@hobo/repo-root`, so the path holds wherever the
package sits in the workspace.

The suites take their source and verification doubles from
`@hobo/cd-core/testing/sources` and `@hobo/cd-core/testing/verification`, and
the JSON helpers from `@hobo/cd-core/sources`, all through the declared
dependency, never through a relative path into another package.
