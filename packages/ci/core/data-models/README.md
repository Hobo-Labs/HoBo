# Shared CI contracts

`ci.proto` owns configuration, account offers, repository connections, jobs, leases,
events and snapshots. `ci.cue` constrains every message; valid/invalid fixtures are
executed by schema-tools. Generated records live under `src/_generated`.
`SequencedCiEvent` pairs a stored event with its position in the partition's
journal and `CiEventPage` is one cursor read of an account's events; the
position orders a catch-up read and is not part of the stored event. A page
holds exactly the account's events; its `more` and `truncated` say when the
page was full and the account has events after it, or older than it.

Lease prices, runner labels and free-allocation validity are pinned when capacity
is reserved. Recovery of an uncertain relay lease uses the runner label observed
on its GitHub host job. When that evidence is unavailable the label stays unknown.
Only settlement and reconciliation can post or amend a charge. Later progress
events preserve the billed minutes, paid amount, consumed credits and timestamps
that determine when to count the charge against provider observations.
Settled free consumption is recorded separately from reserved free minutes so a
host finishing beyond the evidence window cannot be accounted as free. Jobs carry
the exact GitHub job name and their admitted memory class/request; leases persist
that request so active and reserved memory survives worker restarts. For a job
without an explicit memory request, the worker applies its configured job-name
classification and reservation limits. If an admitted lease lacks a valid memory
reservation, the worker blocks new memory admission until the commitment is known.


`policy.proto` defines SDK-authored desired policy separately from the runtime
Account, leases and observed usage. `ci.cue` constrains policy fixtures.
`parseCiPolicy` enforces cross-reference and duplicate checks at the protobuf
JSON boundary; provider/Station authorization requires an external resolver.
Only manual budget periods are accepted until automatic rollover is implemented.
`CiPolicyProvider.capacity` is a oneof of a kubernetes-only ARC `scale_set`,
Dagger `engine`, or Agent37 `pool`; `location` is vercel-only. CUE and
`parseCiPolicy` reject either on another kind. Agent37 fixtures pin documented
CPU/memory/disk shapes, region/type compatibility, immutable template revisions,
idle TTL, the 32 GB memory ceiling and its explicit opt-in, 1–100 unique
lowercase DNS network hostnames or leading-label wildcards (never IP addresses
or wildcard bases with fewer than three DNS labels, including `*.com`, `*.co.uk`,
and `*.github.io`), labels, and monthly budget/create limits.
Agent37 offers pair with `backend: "gh-actions"`. Existing kubernetes fixtures
cover the ARC/Dagger rules.

Azure DevOps offers pair `provider: "azure-devops"` with `backend: "ado"`;
desired policy accepts the same provider kind. CUE and runtime configuration
parsers reject mismatched backend/provider pairs. This authorizes an explicitly
host-bound adapter and does not infer a provider entitlement or remote agent.

Portable Pipeline environment maps reject `__proto__` before protobuf JSON
parsing can discard that declared binding. The CUE fixture and runtime constructor
enforce the same rule across all backends; literal values and ordinary names such
as `constructor` keep their normal meaning.

Execution claims, offers, orders and receipts are not CI records: they are
`@hobo/fleet-core/work` (claims through the `FLEET_CLAIMS` stream in
`@hobo/fleet-nats`), so this package keeps no fleet data model.

`runner_route.proto` owns the runner order (`RunnerOrder`, its steps and retry
policy), one relay job's question (`RunnerRouteRequest`) and the answer
(`RunnerRouteDecision` with every step passed over). `runner_route.cue`
constrains them: a minutes limit only on `github`, a spend limit only on a
hosted provider, and a decision whose fields agree with its outcome. Step
uniqueness is a cross-element rule `parseRunnerOrder` enforces. Fixtures are
under `fixtures/runner_route/`.

`relay_job.proto` owns what a relay job carries between its parts:
the message an answerer receives (`RelayJobMessage`), what it
completes the job with (`RelayJobAnswer`), the route journal entry
(`RunnerRouteEvent`), a machine's advert (`MachineAdvert`), a stored provider
health record (`ProviderHealthRecord`) and one run attempt's facts (`RunFact`,
`JobFact`, `StepFact`, field for field what the insight reports read).
`relay_job.cue` constrains them: a failed answer carries an annotation saying
why, and a decision is on `runner.route.Decided` and nowhere else. It imports
`runner_route.proto`, so this folder's `buf.gen.yaml` generates `.js` import
paths. Fixtures are under `fixtures/relay_job/`; the parsers are in
`src/runner-order/relay-job.ts`.

`job_retried.proto` owns the automatic retry row (`JobRetried`, event type
`job.retried`): the relay writes it before it asks GitHub to re-run a relay
job, one row per repository, run and attempt, and then records what became of
the re-run (`pending`, `started`, `failed`, `refused`) with GitHub's status.
`job_retried.cue` ties each state to its status: `started` only on 201,
`failed` on no answer or a 5xx (a redelivery may ask again), `refused` on any
other answer. Fixtures are under `fixtures/job_retried/`; the parser and the
ledger are in `@hobo/ci-gh-actions` (`src/auto-retry.ts`).
