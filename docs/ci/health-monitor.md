---
type: CI Runbook
title: "CI health monitor: loud fallbacks"
description: "What the CI health monitor reads every two hours, the four signals it raises (H1, H6, H8, H11), the merge-flow signals (M1 to M6) measured after CI Fabric runs, the dependency signals (D1, D2, D3), the merge queue deadline signals (Q1, Q2), the manual-only check signal (V1), the scheduled workflow signal (V2), the formal proof signal (V3), the provider evidence signal (E1), their windows and request budgets, their issues, and what to do when one opens."
tags: [hobo, ci, relay, routing, fleet, monitoring, merge-queue]
---

# CI health monitor: loud fallbacks

Every fallback to a default must leave a record something reads. The monitor is that reader: it turns the
RelayRunner job outcomes, legacy route notices, fleet queue waits and hosted runner minutes into issues,
so a signal that stops carrying a value is raised within two monitor runs instead of failing silently. Design:
ADR-0180. RelayRunner now selects a runner for each HoBo workflow job. The monitor reads the HoBo relay's public `/healthz` (H11). H2
(routing slip unusable) and H3 (no routing slip) were retired with the routing slip, and H4
(reporter silent) and H10 (allowance spent) read the hosted relay's reporter status route, which was retired
with the verdict. None of them is
computed and their numbers are not reused.

| Piece | Where |
| --- | --- |
| Script (node builtins only, runs straight from a checkout) | [`scripts/ci/ci-health.mts`](../../scripts/ci/ci-health.mts) |
| Tests and recorded fixtures | `scripts/test/ci-health.test.ts`, `scripts/test/fixtures/ci-health/` |
| Workflow (every two hours, on dispatch, and after each HoBo CI Fabric run) | [`.github/workflows/ci-health.yml`](../../.github/workflows/ci-health.yml) |
| Lint allowance: the GitHub-hosted jobs `ci-health`, `merge-flow`, `main-red`, `dependencies` and `provider-evidence`, which run independently of the fleet they watch | `scripts/checks/lint-actions.ts` (`recoveryJobs`) |
| Merge-flow script, its tests and recorded window | [`scripts/ci/merge-flow-metrics.mts`](../../scripts/ci/merge-flow-metrics.mts), `scripts/test/merge-flow-metrics.test.ts`, `scripts/test/fixtures/merge-flow/` |
| Dependency script and its tests | [`scripts/ci/dependency-monitor.mts`](../../scripts/ci/dependency-monitor.mts), `scripts/test/dependency-monitor.test.ts` |
| Manual-only and scheduled check script and its tests | [`scripts/ci/manual-lanes.mts`](../../scripts/ci/manual-lanes.mts), `scripts/test/manual-lanes.test.ts`, `scripts/test/coverage-nightly.test.ts` |
| Provider evidence script and its tests | [`scripts/ci/provider-evidence.mts`](../../scripts/ci/provider-evidence.mts), [`scripts/ci/evidence-observations.mts`](../../scripts/ci/evidence-observations.mts), `scripts/test/provider-evidence.test.ts` |
| What each provider source said (CUE schema and records) | [`scripts/ci/data-models/provider_evidence.cue`](../../scripts/ci/data-models/provider_evidence.cue) |
| Merge-flow thresholds (CUE schema and values) | [`scripts/ci/data-models/merge_flow.cue`](../../scripts/ci/data-models/merge_flow.cue) |

The workflow holds `actions: read`, `checks: read`, `issues: write`, and `contents: read`; no OIDC token. The
`CI health` job checks out one commit of `main` in full, because [formal proofs](#formal-proofs) can read any file,
and a step before the monitor writes the relay's input closure to `relay-inputs.json`
([`scripts/ci/relay-inputs.mts`](../../scripts/ci/relay-inputs.mts)). It needs no `pnpm install`: Node 24 runs the
`.mts` files directly. Only the `Provider evidence` job installs and builds, because it reads the built provider
packages, and it installs `cue`.

## What it reads

**Window.** From the `windowEnd` of the newest uploaded `ci-health-report` artifact to now; the last two hours
when there is none. Every run uploads its report, breach or not, so a breaching run still moves the window
on. A run that could not read its window (rate limit, request budget, API failure) uploads a report whose
`windowEnd` is the previous one, so the next run reads that window again.

**Requests.** Up to ten pages of 100 runs, newest first, and three pages of 100 jobs per run. The monitor
reads jobs for up to four runs concurrently. It counts skipped runs, and cancelled runs of its own workflow and
of **Merge queue reaper**, without reading their jobs: those run only on GitHub-hosted runners. The hosted
minutes a cancelled one used before it stopped are missing from the total. It still reads the annotations from **Route runners** and, on
older main-gate runs, **Main workspace plan**, whose `reroute` step printed the same titles. RelayRunner
results come from the jobs responses. The window scan reserves 24 requests for relay freshness, issue calls
and retries within the hard cap `READERS` in `scripts/ci/github-allowance.mts` gives it (450). It stops early,
as a failed run whose window the next one reads again, when the requests left this hour are fewer than required
checks and recovery may still need ([performance](performance.md)). The report records `truncated` if page or request limits leave the
window incomplete. A GitHub API GET can retry once after 250 ms for HTTP 500, 502, 503 or 504, with at
most five retries per run counted against the same budget. A rate-limit answer ends the run as failed
(exit 2) without opening an issue. The run's log ends with a `hobo-ci-github-allowance` notice: the hourly
limit GitHub reported, what was left of it and when it resets.

**Relay freshness.** `GET /healthz` on the same origin names the commit the relay serves; the repository's
default branch is compared with it (`GET /repos/{owner}/{repo}` and one `compare`), and the files changed since
are matched against the relay's source directories in `relay-inputs.json` (`apps/relay` and every
workspace package in its pnpm-lock closure). The relay deploys only through HoBo with the owner's store session,
never from a workflow, so nothing else notices a relay left behind its sources. A `/healthz` without a commit,
an unreadable comparison, or a comparison past GitHub's 300-file list with no relay file in it reads `unknown`.

**Route notices.** A `hobo-ci-route` notice (version 3) records the workflow, tier, label, `why` (`pinned`, `batch`, `merge-group` or `automatic`) and `refusedBy` (`queue` or `none`). An automatic run stays on the committed GitHub-hosted label with `why: automatic`, which counts toward fallback paid minutes. So does a structured refusal from the queue. Notices of an earlier version are not read. H1 counts fallback warnings without a structured refusal and failed or timed-out RelayRunner jobs.

## Signals

| Signal | Computed from | Breach | First thing to check |
| --- | --- | --- | --- |
| **H1** routing did not run | Failed or timed-out `relay-… / RelayRunner` jobs and legacy `hobo-ci-route-fallback` warnings without a structured refusal | any | The RelayRunner job log or, on older runs, the route script's log |
| **H6** stall | jobs on `hobo` or `hobo-trunk` that waited, or have been queued, more than `CI_HEALTH_STALL_MINUTES` (default 30) for a runner; **Main full gate** is left out (it waits on its concurrency group). GitHub-confirmed disconnects on `hobo-local-*` also count, even when the requested label names a hosted image. Routing charges the same annotation against the pool ([performance](performance.md)). | any | The fleet and the route for a queued job, or the named local host for a disconnect |
| **H8** paid minutes | GitHub-hosted job minutes that GitHub charges for, started to completed rounded up to the minute, leaving out the route job, the fleet probe's `local box enrolled` gate, the release PR gate and this monitor; split by the route (`pin`, `fleet`, `fallback`, `unrouted`) | more than `CI_HEALTH_PAID_MINUTES_PER_WINDOW` (default 150) | The jobs with the most paid minutes, linked in descending order |
| **H11** relay stale | `/healthz` commit against the default branch, filtered to the relay's source directories | any relay source changed since the served commit | Deploy the relay from an owner store session |

H8 decides what is paid from the repository's visibility and the runner. GitHub does not charge for
[standard runners in a public repository](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
and does charge for larger runners there (checked 2026-12-23). A standard runner is a `GitHub Actions <n>`
runner with a label in `STANDARD_HOSTED_LABELS`, GitHub's published list. Such a runner with any other label
counts as larger, and so does a job whose label starts like a GitHub image without being on the list, such as
`ubuntu-24.04-16core`. If the visibility cannot be read, standard runners count as paid. Free minutes appear
in the H8 summary and in the report's `freeHostedMinutes` as capacity used, because they still take hosted
runner slots; they never breach. GitHub does not document how a job names a larger runner, so one with an
unrelated custom name and label is not counted. Teach `hostedRunner` its label before using one.

The split uses the legacy route job's notices. `unrouted` includes jobs whose runs have no usable legacy
route notice, including jobs placed by RelayRunner. RelayRunner selects runners per job, so inspect the
job links and their relay results to distinguish GitHub-hosted overflow from jobs that request a GitHub
runner for Docker or npm publishing. When the monitor samples only part of the window, H8 still
reports a breach if the sample exceeds the limit. A sample below the limit is `unknown` until
the entire window can be counted.

## Issues

For each breach the monitor opens an issue titled `[ci-health] <signal>: <summary>`, labelled `ci-health` and
assigned to `CI_HEALTH_ASSIGNEE` (an `env` in the workflow file); if GitHub refuses the assignee the issue is
opened unassigned. When an open issue already carries that signal's prefix it updates that issue in place (merge-flow
uses the same `syncSignalIssues` helper). When a signal reads `clear`, the monitor comments that it cleared and
closes the open issue for that signal. `unknown` signals leave existing issues alone. The run exits 1 on any
breach, 0 when clear.

## Main red

The `Main red` job runs after every HoBo CI Fabric run on a push to `main`
(`scripts/ci/main-red.mts`). For each job that failed, it reads the job log,
names each failing vitest or node:test test with its repository file (the
package directory comes from Vitest's `RUN` line), and opens one issue titled `main red: <check>`, labelled `ci-health`. A later
red run of the same check rewrites that issue's body rather than opening
another. A green run comments on every open `main red:` issue and closes it.
The body ends with the failing files in a `main-red-files:` marker.

`pnpm run stack:land` reads those markers before it queues anything. When the
stack it would land changes a red file that another open, ready pull request
also changes, it refuses with `main is red on <file> (#<issue> …) and #<n>
already changes it; land that fix instead`, so a second fix for the same red
test does not join the queue. Four pull requests once fixed one red test on
`main` at the same time; one of them broke every merge group it joined.
The pre-tool hook does not make this check: it would need a GitHub read on
every tool call. `scripts/test/main-red.test.ts` replays a fixture red run
(`scripts/test/fixtures/main-red/red-run.txt`) through the issue and the
refusal.

## Merge flow

The `Merge flow` job in the same workflow measures how fast work reaches `main`, so a stack that stops
draining or a queue that stops landing opens an issue within hours. On 2026-12-17 a 305-layer stack had
been open for two days and main had 16 landing gaps over 30 minutes (610 minutes in all) in 24 hours,
and nothing reported either.

**When it runs.** After every `HoBo CI Fabric` run completes (`workflow_run`, for pull requests and pushes as
well as merge groups, because a stuck queue starts no merge-group runs at all: on 2026-12-20 #6293 headed the
queue with no run from 05:58Z to 07:12Z), on the two-hour schedule and on dispatch. GitHub starts schedules unreliably on
this repository (2 of 288 five-minute schedules in one day), so the schedule is only a backstop for a queue
that is empty because nothing is landing. A run started by `workflow_run` skips itself when the newest
`merge-flow-report` artifact is younger than `minIntervalMinutes`, which bounds it to a few full runs an
hour. Runs share one job-level concurrency group, so at most one runs and one waits.

**What it reads.** GitHub REST only, over the trailing `windowHours` (24): open pull requests, pull
requests merged into `main`, the repository's issue events (up to 80 pages of 100) for merge-queue entries and
removals and for pull requests marked ready or moved to another base, and workflow runs in half-hour slices,
newest first (the runs list returns at most 1,000 per query, and one hour of 2026-12-23 held that many). A merged
pull request's own events are read only when it was opened before the oldest event in the shared list. The runs list has no completion time, so a completed
run's `updated_at` stands in for it: it is never earlier than the completion, so it can only shorten a
measured wait. A green run recorded without one never counts towards a stall. About 230
requests on 2026-12-24 for 491 landings and 12,700 runs, capped by the `merge-flow` entry of `READERS` in `scripts/ci/github-allowance.mts` (320) and stopped, like the health monitor, when required checks and recovery may need what is left; the report records
`truncated` when a cap cut a read short, which drops the oldest runs. Until then each landing cost a read of its
own, so every run stopped at a cap of 600 and lost its newest runs, the ones M4 judges. It uses `GITHUB_TOKEN` when set and otherwise `gh api`, so a local run needs no token in the
environment.

| Metric | Definition |
| --- | --- |
| Landed per day | Pull requests merged into `main` in the window, scaled to a day |
| Landing gaps | Minutes between consecutive landings plus the open gap since the last one: median, p90, and the count and total of gaps over `slowGapMinutes` (30) |
| Lead time | `ready_for_review` (the first one; the opening time for a pull request never in draft) to merged, median and p90 |
| Merge-queue time | The last `added_to_merge_queue` before the merge to merged, median and p90 |
| Queue entries without a run | The M4 entries: queued, built past by a later entry, and still without a `merge_group` run |
| Queue removals | `removed_from_merge_queue` events: `merged` (the pull request landed on `main` within two minutes), `folded` (merged into a stack branch instead), `evicted` (removed by the queue without a merge: a failed or timed-out group) and `dequeued` (removed by a person). REST carries no reason field, so these classes are inferred from the actor and the merge time. |
| Open stacks | Open pull requests chained by head and base branch. A stack's bottom targets `main` or a branch with no open pull request; its layers are the longest chain, and its oldest layer is the oldest ready (non-draft) pull request in it |
| Wasted CI | Workflow runs in the window, how many ran for pull requests whose base is not `main` (stack layers), and cancelled and skipped runs by triggering event |

| Signal | Breach | First thing to check |
| --- | --- | --- |
| **M1** stack not draining | The deepest open stack has more than `maxStackLayers` (20) layers, or a stack of two or more layers has a ready layer open more than `maxStackAgeHours` (6) | Land the stack as one unit (the `gh-stack` skill): merge the layers top-down into their bases, then queue the bottom pull request once |
| **M2** landing stalled | Nothing landed for more than `maxLandingGapMinutes` (60) while a ready pull request has targeted `main` for more than that long, counted from the latest of its opening, its last `ready_for_review` and its last base change | The merge queue page and the newest `merge_group` Fabric run: an evicted group, a runner shortage or auto-merge left off |
| **M3** queue dwell | Merge-queue time p90 above `maxQueueDwellP90Minutes` (60) | Evidence splits each landing's queue time into wait before the first `merge_group` run, merge-group CI, and the gap after green before merged, plus merge_group workflow wall p90 in the window. A high queue-time p90 with a low merge_group wall p90 means backlog wait, not slow Fabric jobs. Also check evictions in the evidence. |
| **M4** merge queue stuck | Either of two states. First, an open pull request whose last `added_to_merge_queue` is more than `maxRunlessEntryMinutes` (10) old and not followed by a removal has no `merge_group` run on a `gh-readonly-queue/…/pr-<n>-…` branch since then, while a pull request queued after it has one or it has headed the queue for more than those `maxRunlessEntryMinutes` (counted from its own entry or, if later, from when the last entry ahead of it left). The queue builds its oldest entries first, so a head without a run is stuck, as #6293 was from 05:58Z to 07:12Z on 2026-12-20; any other entry with no later run behind it is waiting for a build slot and is not reported. Queue membership comes from each pull request's own `added_to_merge_queue` and `removed_from_merge_queue` events and its open state, never from the `gh-readonly-queue` refs, which still listed `pr-3621-…` on 2026-12-20, two weeks after #3621 left the queue | Read the evidence first: for each stuck entry the monitor tries the merge with `main` (`scripts/ci/queue-conflicts.mts`), because the queue builds nothing for a pull request that conflicts and GitHub does not say so (#6965 and #7144 waited over an hour on 2026-12-23). If that merges, it also tries the entries ahead of it that have a run, oldest first and at most 20 merges per report, each one GitHub request and about two seconds: #7824 merged with `main` on 2026-12-26 but conflicted with #7890 ahead of it, so the queue built nothing for it. If the evidence names conflicting files, remove the pull request from the queue, wait for the pull request ahead to land if it names one, merge `main` into its branch, push, and queue it again once CI passes. The monitor also comments this on the pull request, once each time it is queued. Otherwise close the pull request to take it out of the merge queue: turning auto-merge off leaves it queued, and REST has no dequeue call. Then reopen it and queue it again with `pnpm run stack:land -- --apply --pr=<n>`. On 2026-12-20 #6316, queued at 05:43Z, got no run while #6317 behind it ran green at 05:51Z. Second, `main` could have moved for more than `maxQueueStallMinutes` (30) and did not: the clock starts at the later of the last landing and the moment the first still-queued green `merge_group` run finished, so time with an empty queue or with groups still building does not count (on 2026-12-22 #6555 was reported 15 s after its group went green, because main had been quiet for 47 min before that). The evidence names the oldest queued entry. It advises closing that entry only when it has no run or its run finished more than `maxQueueStallMinutes` ago; otherwise leave it queued. On 2026-12-20 main sat at the 05:57Z landing while #6317 was green from 06:01Z. The stuck head was #6289, the oldest entry without a run: toggling its auto-merge changed nothing, and closing it moved `main` within 90 s |
| **M5** CI health monitor stopped | The newest `ci-health-report` artifact is more than `maxHealthReportAgeHours` (48) old, or there is none. Every scheduled `CI health` job uploads one, breach or not, so a schedule GitHub no longer starts and a monitor that crashes both show. The longest gap between the 40 newest reports on 2026-12-26 was 22 hours. It costs one request per measurement. If the whole workflow is disabled, nothing reports it | The newest scheduled run of `ci-health.yml` |
| **M6** merge groups waiting for a runner | A `merge_group` job has been queued for a GitHub-hosted runner for more than `maxRunnerWaitMinutes` (8). The summary says how many hosted runners pull request jobs and merge-group jobs hold at that moment. The limit sits between the 5.4 minutes a merge-group job waited at most before the stall of 2026-12-26 and the 22 minutes one waited during it. The jobs of active merge-group runs are read on every measurement, one request each. Pull request runs are read only once a merge-group job is over the limit. At most 30 requests go to both, and the summary says "at least" when some pull request runs were not read | If pull request jobs hold most of the 20 runners, too many pull requests are validating at once: check that every pull request job in `hobo-ci.yml` still has its `hosted-pull-request-*` concurrency group, and cancel superseded pull request runs. If they hold few, look at releases, scheduled workflows and other repositories in the account, which share the same limit |

The thresholds live as data in `merge_flow.cue`, constrained by `#MergeFlowThresholds` in the same file.
The workflow installs the cue release pinned in `mise.lock` (checksum checked) and the script reads
the values with `cue export`, so CUE enforces the constraints whenever the values are read.

**Conflicts.** For each stuck queue entry the job fetches three commits without history or file contents
(the pull request's head, `main` and their merge base) and runs `git merge-tree`, which reads only the
files both sides changed. `contents: read` covers the fetch. The comment needs `pull-requests: write`:
`issues: write` covers comments on issues only, and GitHub answers 403 for one on a pull request. Only the
`Merge flow` job holds that permission. An entry it cannot check keeps the close and reopen advice with the reason,
and a comment GitHub refuses is a warning on the run.

**Issues.** The same `ci-health` label and assignee, titled `[ci-health] M<n>: <summary>`. A breach opens
the signal's issue, or rewrites the title and body of the one already open instead of commenting on it, so
repeated runs do not flood it. Unlike the H signals, a merge-flow issue closes itself with a `Cleared`
comment once its signal is clear, because each of these is a state of the queue rather than a fault that
someone must fix and confirm. The run exits 1 on a breach and 0 when clear.

```bash
# Live, read-only: prints the report and records the window for a fixture.
node scripts/ci/merge-flow-metrics.mts --dry-run --record merge-flow.json.gz
# Offline, from a recorded window.
node scripts/ci/merge-flow-metrics.mts --replay scripts/test/fixtures/merge-flow/2026-12-17-hobo.json.gz
```

## Running it

```bash
# Locally, against the live repository: prints the report, writes no issue.
GITHUB_TOKEN=<a token that can read Actions> node scripts/ci/ci-health.mts --dry-run
```

`--dry-run` (or the workflow's `dry-run` input) prints and uploads the report under `ci-health-dry-run`, so it
does not move the scheduled window, writes nothing to issues and exits 0 unless the window could not be read.
The report is written to
`ci-health-report.json` (`CI_HEALTH_REPORT_PATH` to change it) and to the step summary.

The first local dry run against the live repository (2026-11-12, two-hour window, before the route notices
reached `main`) read 100 runs (`truncated`) in 160 requests: H1, H2, H3 and H6 clear (H2 and H3 since retired), H4 and H10 (since retired)
`unknown`, and H8 at 565 paid minutes, all `unrouted`. Revisit the H8 default once the notices are on `main`.

## Dependencies

The `Dependency health` job runs on the two-hour schedule (GitHub starts about three of those a day here)
and on dispatch, where the `dry-run` input writes no issue. It opens, updates and closes its own issues.

| Signal | Computed from | Breach | What to do |
| --- | --- | --- | --- |
| **D1** known vulnerabilities | Every package version the production dependencies in `pnpm-lock.yaml` reach, sent to npm's advisory endpoint, less the unexpired entries in [`dependency_advisories.cue`](../../scripts/ci/data-models/dependency_advisories.cue) | any match, an expired exception that still matches, or an exception that matches nothing | Upgrade the package, or the parent that holds it back. Add an exception only when no fixed version can be used, after checking whether the vulnerable code is reachable |
| **D2** updater stopped | The latest finished Dependabot update run of each ecosystem in `.github/dependabot.yml` | it did not succeed, or none finished in 9 days | Read the run's log. The npm job failed unseen from 16 November to 21 December 2026 |
| **D3** release-age exceptions | Each entry in [`release_age.cue`](../../scripts/ci/data-models/release_age.cue), looked up in `pnpm-lock.yaml` and on npm | the version is a week old, or the lockfile no longer holds it | Delete the entry |

A registry or GitHub read that fails makes its signal `unknown`: the job exits 2 and leaves the issue as it is.
D2 reads whether a run passed. It cannot tell that a passing run left an update out.

An exception names the advisory (`GHSA-…`), the package, a reason of at least 30 characters and an `expires`
date, and holds through that date:

```cue
exceptions: [
	{
		advisory: "GHSA-2222-3333-4444"
		package:  "example"
		reason:   "only parses files this repository wrote; fixed by parent 3.0"
		expires:  "2027-01-31"
	},
]
```

Pull requests are checked by the [`vulnerable-dependencies` lane](lanes.md#vulnerable-dependencies), which
fails only on what the change adds. The [`release-age` lane](lanes.md#seven-day-wait-on-new-versions) checks the
age of added versions.

## Provider evidence

HoBo refuses a provider product once the evidence behind it is out of date, on every machine at the same moment.
Tests use fixed clocks, so they stay green when that happens. The `Provider evidence` job builds the provider
packages, reads the expiry each one publishes and compares it with today, on the two-hour schedule and on dispatch.
It then reads every page those products cite and compares it with what was recorded. It never runs on a pull
request, so neither a date that passes nor a page that changes can turn an unrelated change red. The job takes
the 90-day window from `packages/internal/manifest/profiles/src/evidence-window.ts`, the one the packages use.

| Signal | Computed from | Breach | What to do |
| --- | --- | --- | --- |
| **E1** provider evidence | `evidenceExpiresAtMs` on every signed product definition and `validUntil` on every runner price, in `packages/internal/providers`; the pages they cite; and the records in `provider_evidence.cue` | any has expired, or expires within 30 days; a page no longer says what was recorded; or a date has no record | Open each page the issue lists. Correct the definition where the page changed, then record what the page says and the date you read it |

The date records that a person or an agent opened the page and compared it with the definition. Never move it to
clear the issue without that reading. An agent that does the reading opens each page itself, corrects what changed
and records `readBy: "agent"`. The owner's legal review of vendor terms is separate, and no agent dates it. The
issue lists every dated product, soonest first, and closes itself once all have more than 30 days left and every
page still says what was recorded. A definition that names no page is listed with every page its package cites.

**What was observed.** A date alone does not show that anyone read a page. So `provider_evidence.cue` records, for
each cited page, the date and what the page said that supports the product: `quotes` copied from its visible text,
or, for a page about an npm package, the latest version on that date. `read` names another address with the same
content when the cited page refuses programs, as github.com does. `readBy` says whether an `agent` or a `person` read
the page, and every record dated 2026-12-26 or later must have it. An older record without it does not say who read
the page. The issue marks each page that fails:

| Mark | Meaning | Signal |
| --- | --- | --- |
| **changed** | The page is gone or lacks a quote, or npm's release dates give another latest version for the recorded date | breach |
| **unobserved** | The product carries a later date than the record, or there is no record, or no dated product cites it and its package no longer names it | breach |
| **unread** | The page answered with an error, or did not answer, three times | `unknown`: the issue stays as it is |

The npm latest is computed from the release times as of the recorded date, so a later release does not breach.
Compare it with the pinned version when you next read the page. Quotes are compared without spaces or tags. Never
cite an address whose request creates something, such as `https://upstash.com/start-redis`. When a provider page
adds fields to a pricing line, copy the full visible line into `quotes` (for example Lizard's medium runner at
`https://lizard.build/ci` now lists `40 GB disk` beside vCPU, memory, and price). When a page moves its size,
memory, disk and price table to another address, copy the limits it still prints and the line pointing to the new
page (as `https://lizard.build/docs/platform/limits.md` now does for
`https://lizard.build/docs/sandboxes/templates.md`).

`scripts/test/provider-evidence.test.ts` runs without the network on every pull request that touches root
`package.json` or provider packages, a provider package's `src`, its contracts, or the records. When a dated
product needs a new observation, copy the exact words from the cited page into
`scripts/ci/data-models/provider_evidence.cue`. A paraphrase from a provider note will fail the monitor’s text
comparison. A page that only moves or rewords a fact also shows as **changed**: check that the fact still holds,
then replace the quote. The test rejects:

- a `CHECKED_AT`, `checkedAt` or `checkedOn` date later than every record for its package, or in a package that dates
  a product and has no record;
- a runner price, in the financial models or the hosted price list, that differs from the `usdPerMinute` recorded for
  the page it cites, or that has no such record;
- a runner price whose `observedAt` is later than that record;
- a recorded price no runner has;
- a request in a guest provider's recorded contract that no quote for that package documents. `recordedCalls` names
  the contract;
- a package with a dated product and no such contract, unless every product in it declares
  `bootstrap: "operator-credential"` and so needs the owner's own account.

Copy the address into the quote as the page prints it. `{name}`, `$NAME` or an empty segment stands for any value;
`<name>` in Markdown is read as a tag, so `/v2/<name>/manifests/<reference>` is recorded as `/v2//manifests/`. A
command is recorded with its subcommand, such as `npx create-db create`. Because the monitor compares the same quotes
with the live page, a page that drops an endpoint HoBo calls breaches. The check compares paths and commands, not
hosts, methods or fields.

A record computes each price from the figures its page prints, such as `0.036 / 60` for an hourly rate. The catalog
may round up to the next millionth of a dollar. So a runner price, its date and its record change in the same pull
request. Read the page, correct the figures and the quotes, and delete the record of a page nothing cites any more.

The test does not compare plan fees, free minutes or concurrency with the page. It does not ask for a record of a
date that no product's expiry is computed from, such as a list-price transcription or an upstream version pin.

Definitions marked unsigned are left out, because selection refuses them whatever their date. So are definitions
that declare no expiry and packs whose caller supplies one. A package that is not built, or an expiry that is not a
date, makes the signal `unknown`: the job exits 2 and leaves the issue as it is. So does a page that could not be
read, unless something else breaches.

## Merge queue deadline

A merge-group planner chooses a plan that finishes inside the merge queue's check timeout, which it reads from
`.github/rulesets/main.json`. GitHub enforces the live rule, not that file, so a step of the `CI health` job reads
`GET /repos/{repo}/rules/branches/main` once per run and compares the two.

| Signal | Reads | Breach | What to do |
| --- | --- | --- | --- |
| **Q1** queue timeout | the live `merge_queue` rule's `check_response_timeout_minutes` | it differs from the recorded ruleset | Find out which value is intended. Correct the file, or ask the owner to correct the setting. `scripts/test/workflow-job-timeouts.test.ts` then holds the merge-group job limit to five minutes less |

| **Q2** lane times | the `lane time forecast` notice each merge-group validation job leaves, in the newest two of the last five finished groups that carry one | a job ran over 25% and over 60 seconds longer than its forecast | Read the job the issue links. If the slower time is real and stays, raise that lane in `scripts/ci/validation-pool.mts`; if one test got slow, fix the test |

The forecast in the notice is the one the planner uses, so a table that has gone stale shows up here before a group
misses its deadline. Reading it takes at most about 55 requests, usually 20 or fewer.
It gives way when the shared GitHub allowance runs low, and Q2 is then `unknown` until the next run.
Each issue closes itself once its signal is clear. A read that returns no merge queue rule, or no notice in any of
the five groups, is `unknown` (exit 2) and leaves the issue as it is. The script is `scripts/ci/merge-deadline-health.mts`; its tests are in
`scripts/test/ruleset-drift.test.ts`.

## Manual-only checks

A lane whose definition in `scripts/ci/lanes` lists `workflow_dispatch` and no other event cannot fail a pull
request, so a change that breaks it merges green. A step of the `CI health` job reads when each such lane
last ran on `main` and writes one line per lane to the step summary and to the V1 issue. It adds no job and starts
no lane. It does the same for the suites of `verification.yml` that are not lanes and for every workflow whose only
event is `workflow_dispatch`, which it judges by the result of the whole run.

| State | Meaning | Breach |
| --- | --- | --- |
| passed | The newest verdict is a pass at most 30 days old. The line gives its commit, age and job | no |
| stale | The newest verdict is a pass more than 30 days old | yes |
| red | The newest verdict is a failure or a timeout. The line also gives the last pass, if there is one | yes |
| never run | No dispatched run on `main` reached a verdict | yes |

**V1** covers every manual-only check, so there is one issue; it closes itself once all of them have passed. Its
lines carry the `gh workflow run` command for each lane that needs one. A red lane stays red until it is
dispatched again on `main`, because nothing else runs it. Three suites also run on a schedule: `scripts-tests` and `ci-guard` every night and
`deep-tests` every Sunday. The monitor counts those runs too, so a red night opens the issue without anyone
starting it. Their API reads are the `verification` entry of `READERS` in
`scripts/ci/github-allowance.mts`. Cancelled and skipped jobs are not verdicts. A pass
says nothing about commits after it: a break shows only once the lane is dispatched or its pass passes the limit.
The state-machine lane also has a 24-hour limit when its inputs change; see [formal proofs](#formal-proofs).

The lanes come from the definitions, so a new one is covered without a change here. Each is matched to its runs
through the suites of [`verification.yml`](../../.github/workflows/verification.yml), whose run name is the suite,
or through the workflow job its `from` field names. A lane that no workflow can dispatch makes the signal
`unknown` (exit 2) and fails `scripts/test/manual-lanes.test.ts`. Workflows come from `.github/workflows`; one whose
`on:` is not a block of event keys does the same, because the monitor cannot tell what starts it.

A workflow with a required input that has no default performs an operation someone asks for, such as
[`app-credentials.yml`](../../.github/workflows/app-credentials.yml). It is listed, but only a failure is a breach.
A whole-run result covers only the jobs that dispatch started: a pass of `hobo-ci-acceptance.yml` without
`dagger_acceptance` says nothing about its Dagger job.

The 30 days come from how often people really dispatched on `main`: between 2 November and 22 December 2026 the
longest gap between two dispatches of one workflow that was in use was 22 days (`hobo-ci.yml`, 11 November to 3
December).

## Formal proofs

**V3** covers the proofs that the manual-only lane `state-machine-verification` runs: the `verify-*` skills, their
mutation suites and the package proofs no other job runs. It opens
when a commit on `main` has changed a file one of them reads and the lane's last pass is more than 24 hours old, and
names those proofs. A newer pass keeps it closed; the monitor's report still names the changed proofs. The step in `CI health` takes the commit of the last pass, fetches it, lists the files that differ from
the checked-out `main`, and asks [`scripts/ci/state-machine-scope.mts`](../../scripts/ci/state-machine-scope.mts), the
lane's own selection, and [`scripts/checks/proof-scripts.mts`](../../scripts/checks/proof-scripts.mts) which proofs they reach. A change no proof reads, such as this page, leaves it closed. When a
shared input changed (the lockfile, the proof drivers), it says every proof and names that input.

To act, run the command in the issue. The dispatch runs every proof. There is one issue; each monitor run updates it,
and it closes itself after a pass. The 24 hours are there because a pass takes about 30 minutes and 57 of the 60
commits before 27 December 2026 changed an input of at least one proof, so on a busy day an issue with no delay never
closed. When the last pass cannot be fetched or the checkout is
sparse, the signal is `unknown` (exit 2). The code is [`scripts/ci/proof-inputs.mts`](../../scripts/ci/proof-inputs.mts)
and its tests are `scripts/test/proof-inputs.test.ts`. It makes no API request of its own.

## Scheduled checks

**V2** covers every workflow in `.github/workflows` that runs on a schedule, except this monitor. The list is read from
the workflow files, so a new scheduled workflow is covered without a change here. The same step reads the completed runs
on `main` and uses the states above with a shorter limit: 3 days for a workflow that runs daily or more often, 15 days
for a weekly one. GitHub can skip a scheduled run, so one or two missing nights, or one missing week, are allowed.
Cancelled runs are not verdicts. A new workflow reads `never run` until its first run ends.

A dispatched run counts like a scheduled one only when the workflow starts on nothing else and its dispatch takes no
inputs. Otherwise a dry run or a push could hide a failed schedule, so only scheduled runs count. For those
(`cd-site.yml`, `merge-queue-reaper.yml`, `pr-supersession.yml`, `release-hobo.yml` and `verification.yml`) the signal stays raised until
the next scheduled run passes, even when someone has already released by hand.

`pnpm run actions:lint` refuses a workflow with a schedule that the signal would miss: `on:` or its `cron` entries
written in a form the monitor does not read, or a schedule tied to a day of the month or a month, for which there is no
limit. The monitor reads one page of runs per workflow, eleven requests in all, inside the 100 that the `manual-lanes` entry of
`READERS` in `scripts/ci/github-allowance.mts` allows each run. The step used 35 on 2026-12-26.

Before this, V2 covered only `coverage-nightly.yml`. The nightly release failed on 18 to 22 December and again on 25
December 2026 without a signal.

`scripts/test/manual-lanes.test.ts` checks which workflows are covered and `scripts/test/coverage-nightly.test.ts` the
states, with a fake HTTP transport whose allowance is unset. The latter also asserts that stand-in provider conformance
suites stay named outside `test/live-*.test.ts`, which `vitest.coverage.config.ts` excludes.

For a red run, open the run the issue links. For [`coverage-nightly.yml`](../../.github/workflows/coverage-nightly.yml),
open its `Coverage floors` job for the floors that were missed, or the failed shard for its tests. Add
tests for the uncovered behaviour or remove dead code; do not lower the floor. The signal closes after the next pass.

The monitor cannot report that it has stopped itself, so the `Merge flow` job does, as **M5** ([merge flow](#merge-flow)).
