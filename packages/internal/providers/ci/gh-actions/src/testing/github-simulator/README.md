# GitHub simulator

An in-memory GitHub that the relay tests and the HoBo CI parity scenarios run against. It needs no network and no GitHub account. It implements the simulator interface in [`../github-simulator-port.ts`](../github-simulator-port.ts) and is part of the relay-job work recorded in [ADR-0183](../../../../../../../../docs/ci/runner-order.md).

```ts
import { GithubSimulator, SimulatedRunnerService } from "@hobo/ci-gh-actions/testing";

const github = new GithubSimulator();
github.queueJob({
	repository: "octo/app",
	name: "title",
	labels: ["hobo-relay"],
	steps: [{ uses: "hobo-labs/hobo/checks/pr-title@v1", with: new Map() }],
});
github.queueJob({ repository: "octo/app", name: "build", labels: ["hobo"] });
await github.deliver(relayWebhookHandler);
```

## What it serves

All of it is reached through `github.fetch` under `github.baseUrl`. Every request is recorded in `github.requests()`, so a test can show that something was never asked for. A URL outside `baseUrl` fails like an unreachable host.

| Area | Routes |
| --- | --- |
| Runs | list (`status`, `event`, `per_page`, `page`), get, get an attempt, jobs (`filter=latest` or `all`), an attempt's jobs, `rerun`, `rerun-failed-jobs`, `cancel` |
| Jobs | get, `logs` (answers 302 to a download URL, as GitHub does; `fetch` follows it by default, returns it for `redirect: "manual"`, and rejects it for `redirect: "error"`), check-run annotations |
| Runners | for a repository or an organization: list (`name`), get, delete, `generate-jitconfig`, and labels (list, add, set, remove all custom, remove one) |
| Repository | the repository, its installation, file contents (`ref` as a branch or its head commit) |
| Git | `GET git/ref/...`, `GET git/commits/{sha}`, `POST git/trees`, `POST git/commits`, `POST git/refs`, `PATCH git/refs/...` |
| Billing | `GET /users/{user}/settings/billing/usage` and `/organizations/{org}/settings/billing/usage`, filtered by `year`, `month` and `day` |
| Runner service | whatever is mounted with `mountRunnerService` under `RUNNER_SERVICE_PATH`; 501 until something is |

Every route above is pinned by the hand-authored pact [`github-simulator-rest.pact.json`](../../../contracts/github-simulator-rest.pact.json), written from GitHub's REST documentation and its OpenAPI description, plus `GET /repos/{owner}/{repo}/pulls/{pull_number}`, which the simulator always answers 404. [`pact-github-routes.ts`](../pact-github-routes.ts) maps each request to its documented route template, and every answer is the simulator's state laid over that route's documented body. A documented field the simulator does not model keeps the example's value, or `null`. The simulator fails closed. It refuses a route, query parameter or request field the pact does not record, and an answer carrying a field or status the pact does not record. It throws from `fetch`, lists the refusal in `fidelityViolations()` and throws from `requests()`, `jobs()`, `runners()`, `deliveries()` and `deliver()`. The package's `test/setup/github-simulator-fidelity.ts` also fails any test that leaves a refusal it never read. Webhook bodies are checked the same way against the documented `workflow_job` and `workflow_run` schemas, so a `workflow_run` webhook carries the documented lite repository, without `visibility` or `default_branch`. No provider has verified this pact.

`simulatorTransport(github)` wraps it as the relay's `GithubTransport`, so code that takes a transport runs against it unchanged. It refuses every path and query the real GitHub App transport refuses, with the same `githubApiUrl` guard, so a request that could never leave the relay fails here too.

Production refuses every `/orgs/` path. `allowOrganizationRunnersRefusedInProduction` opens the organization runner paths the relay-mode answerer already falls back to, and nothing else: `/orgs/{org}/actions/runners` (also with `per_page=100`), `/orgs/{org}/actions/runners/generate-jitconfig` and `/orgs/{org}/actions/runners/{id}`. A test that sets it shows code running ahead of what production allows.

## Webhooks

`workflow_job` (`queued`, `in_progress`, `completed`) and `workflow_run` (`completed`) are signed with `webhookSecret` the way GitHub signs them (`X-Hub-Signature-256`) and carry `X-GitHub-Event` and `X-GitHub-Delivery`. They wait until `deliver(handler)` posts them, oldest first. `dropNextWebhook()` loses the next one, and `redeliver(id)` sends one again with the same id and body. `deliveries()` lists every webhook, including the lost ones.

## Jobs and runners

GitHub's matching rule decides who gets a job: a queued job is offered only to an online, free runner that holds every label the job asks for (compared without case) and serves the job's repository. `claim(runner)` takes the oldest such job and `complete(job, result)` finishes it with a conclusion, outputs, annotations, a log and steps. A job with `needs` stays off GitHub's lists until the jobs it needs finish. It is then queued, with `${{ needs.<job>.outputs.<name> }}` in its `runs-on` replaced by that output, or skipped when a needed job did not succeed, as GitHub does. HoBo routes no job this way; the simulator models it only because GitHub does.

`registerRunner` adds a runner as an administrator would. `generate-jitconfig` adds an ephemeral runner that stays offline until a session opens. Its `encoded_jit_config` uses the format the open-source runner (`actions/runner`) reads: base64 JSON of the `.runner`, `.credentials` and `.credentials_rsaparams` files. An ephemeral runner is removed after its one job.

`SimulatedRunnerService` is the runner service behind the `RunnerServiceClient` port: a session signs in as a registered runner, is offered the jobs the matching rule gives that runner, and completes them with a `RelayJobAnswer`. It passes the port's conformance function. `nextJob` does not wait, because the simulator's clock moves only when a test moves it.

## Clock

`advance(ms)` moves the clock forward, never back. GitHub cancels a job that has been queued for 24 hours, and so does the simulator.

## What it leaves out

These are simplifications. A test should not depend on them.

- A runner registered with neither a repository nor an organization serves every repository. Runner groups and their access rules are not modelled.
- In `runs-on`, only `${{ needs.<job>.outputs.<name> }}` is substituted.
- A skipped dependent sends only its `completed` webhook.
- A run attempt completes when the last job it lists completes, so a test queues every job of a run before it finishes any.
- Runner OS is always `linux`, and the RSA parameters in a JIT config are placeholders.
- `rerun` and `rerun-failed-jobs` on a run that is still running, or has no failed job, answer 403, but GitHub documents only 201 for them, so the simulator refuses that answer as undocumented.
- Release downloads are not served. The machine worker's `actions/runner` archive downloads are answered by the hand-authored pact [`github-runner-release.pact.json`](../../../contracts/github-runner-release.pact.json) through [`runner-release-pact.ts`](../../../test/support/runner-release-pact.ts). No provider has verified this pact.

GitHub behaviour is taken from GitHub's REST and Actions documentation and the `actions/runner` source, read on 2026-11-17. The source files are named in `state.ts`, `rest.ts` and `jit-config.ts`.
