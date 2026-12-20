# @hobo/runners-github

The REAL GitHub Actions execution-host adapter (HOBO-718): both
execution-host ports from control-plane.md, driven against the real GitHub
REST API.

- **RunnerProvider** (`hobo:runner`) — `run(job)` fires a
  `workflow_dispatch` on the configured workflow (default
  `hobo-runner.yml`) with `return_run_details`, tracks the exact run
  GitHub reports for that dispatch to completion and returns a
  `RunnerResult` with past-tense `runner.*` facts. A dispatch answered
  without a `workflow_run_id` fails instead of guessing a run.
- **BuildMachineProvider** (`hobo:build-machine`) — `execute(build)` runs
  the build workflow (default `hobo-build.yml`) on a GitHub-hosted machine
  and resolves the GHCR image that run published into a pullable `ImageRef`.
  The build workflow must tag the image it pushes `run-${{ github.run_id }}`;
  the provider looks up the package version carrying the dispatched run's tag
  and fails when none does, so a newer image from another build is never
  returned. An over-budget build throws the typed `credit.exhausted` failure
  before any dispatch.

## Dispatch handles

`dispatchWorkflowRun` returns a branded `DispatchedWorkflowRun`, built only
by `parseWorkflowDispatchResponse` from the `workflow_run_id` GitHub returns.
`getRun`, `trackWorkflowRun` and `containerDigestForRun` accept only that
handle, so a run found by listing, recency or position cannot be tracked.
`test/dispatch-handle.type-tests.ts` (checked by `typecheck`) holds the
shapes that must not compile, and a fast-check property in
`test/runner-provider.test.ts` checks that earlier runs, in any state, are
never reported as the dispatched run's result.

## Dispatcher routing

`createExecutionHostRegistry` + `selectExecutionHost` rank registered hosts by
the job's total cost against the `CreditLedgerView` (paid units beyond free
headroom times the unit price), then by effective marginal cost, and record the pick
as a `dispatch.Decided` fact. GitHub declares its real list price
($0.006/min hosted Linux runner) and free tier (2,000 min/month), so it
wins while free headroom remains and loses to the cheapest remaining
registered host once exhausted.

## Lanes

- **Replay lane (default):** the `fetch` transport is injected; tests
  exercise exact request formation + response parsing against the
  PACT-recorded responses with no network. The cost-routing tests in
  `test/dispatch.test.ts` select a host without sending a request, so their
  client refuses any `fetch` or token call instead of answering one.
- **Live lane (credential-gated):** a caller holding the owner store session
  passes `githubAppTokenProvider(credentials, { owner, repo })`, which resolves
  `github-app://<owner>/<repo>`: the session mints a short-lived installation
  token from HoBo's GitHub App (`hobo ci app create`) for that repository — no
  personal tokens; the environment is never read — with `HOBO_GITHUB_OWNER`,
  `HOBO_GITHUB_REPO` and optionally `HOBO_GITHUB_WORKFLOW`, to dispatch and
  track a real run.
- **CUE lane:** the dispatch test vets the decision wire against
  `data-models/runner_github.cue` with the pinned cue from `cueBinary()` in
  `@hobo/repo-root`, which fails with the remedy when cue v0.18.0 is missing.

## Install

`hobo add runner-github` registers the Capability Manifest (both ports,
auth posture, cost facts) into the durable registry stream and approves it
for Dispatcher routing (HOBO-710).

## Runner manifests

GitHub, Blacksmith and Depot supply per-category features, rates, provenance and broker details to `defineExecutionHostManifests`. The factory publishes both host categories and checks the two-port, secretless contract. Agent37 uses only the common bundle writer because its instance pricing and port contract differ.
