---
type: Runbook
title: "Application runbook: roll out Nod"
description: "Open hosted Nod to owners in stages, stop new deployments within five minutes, and roll back without touching an existing owner."
tags: [hobo, runbook, nod, release, maintenance]
---

# Roll out Nod

**Status: switched off.** No stage is open, no decision has been made, and nobody
has deployed Nod on HoBo hosting. This page is a procedure, not a promise that a
step has worked in production.

One record decides whether someone may deploy Nod:
[`public-release.json`](../../../examples/nod/src/public-release.json). The website
reads that file. The host that deploys reads the version last published to it, and
checks it before each new deployment from the CLI, an agent, a delivery lane or a
`hobo cd` promotion.

The record does not affect:

- Nod in containers on someone's own computer. That is free and always allowed.
- Owners who already have Nod. They keep access, backup, restore, export, support
  and removal. They can also redeploy every bundle they were admitted for. An update to
  another bundle is checked like a new deployment. An install keeps its place until
  its owner removes it.

Two commands need extra care:

- **`hobo cd`** checks the record when a promotion is requested and again when it is
  applied, so a stop also refuses a promotion that was waiting for approval. Rolling
  back to what a Camp ran just before always works.
  - Each Camp counts as one install, and promoting Nod to another Camp is a new
    deployment. The place is free again when Nod is removed or replaced there.
  - A failover moves a running install, so it always works, even after a stop.
  - The Station reads the record in the `HOBO_HOME` of its own computer. If several
    computers serve one Station, publish and stop on each of them.
  - A Station on Vercel can't store a record, so it refuses Nod. It can't recognize
    Nod by its images alone. Don't offer Nod there.
- **`hobo up --broker`** always refuses an application that needs a release record.
  A remote broker receives only the application's name, so it cannot check the
  bundle. Run `hobo up` on the host that holds the record instead.

## Stages

| Stage | Active installs, at most | Who | Accountable person |
|---|---|---|---|
| `closed` | 0 | Nobody | Pending |
| `internal` | 1 | The HoBo team | Pending |
| `pilot` | 10 | Invited owners | Pending |
| `limited` | 50 | Anyone | Pending |

The schema enforces these ceilings, and `maxInstalls` can set a lower one. There is
no unlimited stage. Name the accountable person in `stage.accountable` when you
open a stage. For `pilot`, use the `restricted-pilot` decision and list the invited
accounts in `tenants`.

`internal` is the trial that produces the first evidence. With the
`restricted-pilot` decision and one invited account, it admits that install while
evidence is still `missing`. Everything else in the record must already hold.

Move up one stage at a time, and only when the current stage has met every item
below with proof linked in the record.

## Before you open a stage

Fill in the record with real evidence. Leave anything that was not run as `missing`.

| Field | What it needs |
|---|---|
| `target` | The digest of the exact bundle, its provider and its model sign-in path. The digest covers each container's image, settings and ports. |
| `evidence` | First use, offline use, costs, backup, recovery and cleanup, each checked on that bundle. A check counts for 30 days at most. |
| `support` | Who answers owners, how to reach them, and the date cover ends |
| `legal` | Who reviewed it, when, and the proof |
| `decision` | Go, hold or restricted pilot, who decided, what was measured, the known gaps and the retest date |

If the offline check fails, set `evidence.offline` to `withdrawn`, remove the
offline claim from the site and the Nod guide, and decide on the narrower release.

## Publish a record

1. Raise `version` and make the change in `public-release.json`. Get it reviewed
   and merged.
2. On the host that deploys Nod, as its owner and not through an agent, run:

   ```sh
   hobo broker release --request examples/nod/src/public-release.json --json
   ```

3. Read `verdict` in the output. `admitted` must be what you expect, and `refusals`
   must list every reason that should still apply.

A bundle, provider or sign-in path that differs from `target` is refused. So is a
deployment after an expiry date, or one with an image that isn't pinned to a
`sha256` digest. Nod's own images use local tags today, so publish them to a
registry and pin them in the Bindle before the first stage.

## Signals

HoBo does not page anyone about these yet. Until it does, the accountable person
checks them at least once a day while a stage is open.

| Signal | How to check | What to do |
|---|---|---|
| One owner could reach another owner's data | An owner's or agent's report, or an access test | Stop at once with `cross-owner-exposure` |
| A charge nobody approved | `hobo broker billing` with `reconcile`. An unexpected charge stops new deployments by itself. | Check `stoppedReleases`. If it is empty, stop with `unexpected-charge`. |
| Evidence, support or the decision expires within 7 days | The dates in `status` | Renew it, or let new deployments close |
| The stage is full | `activeInstalls` in `status` | Hold, or review the next stage |
| A refusal you did not expect | `release.*` codes in the output of `hobo up` or `hobo cd status` | Compare the request with `target` |

To read the state:

```sh
echo '{"action":"status"}' > status.json
hobo broker release --request status.json --json
```

## Stop new deployments

Target: five minutes from the decision to the first refused deployment. Anyone on
the host may do this, including an agent.

1. Write `stop.json`. Use `cross-owner-exposure`, `unexpected-charge` or `operator`
   as the cause.

   ```json
   {
     "action": "stop",
     "application": "nod",
     "cause": "operator",
     "reportedBy": "your name",
     "detail": "what you saw"
   }
   ```

2. Run it on every host that deploys Nod, including each one that runs `hobo cd`:

   ```sh
   hobo broker release --request stop.json --json
   ```

3. Check that `refusals` starts with `stopped`. `HOBO_RELEASE_UNKNOWN` means the
   name is wrong or this is the wrong host, and nothing was stopped.
4. Try a new deployment. It must fail with `release.stopped`.
5. Check that an existing owner can still open Nod and see their data.
6. Set `switch` to `off` in `public-release.json` and publish that version, so the
   website says the same.

A stop needs no website release and removes nothing. A deployment that passed the
check before the stop still finishes: list active installs and look at the newest.

## Roll back

Rolling back means returning to the last record you trusted. Never remove an
owner's install to do it.

1. Stop new deployments as above.
2. Copy the trusted record. Give it a `version` above the one that was stopped and
   keep `switch` at `off`.
3. Merge and publish it. Publishing a later version ends the stop, so the `off`
   switch is what keeps deployments closed.
4. Fix the cause and collect new evidence for the bundle you will offer.
5. Record a new decision. Then set `switch` to `on` in another version.

If an owner's data was exposed, follow the [security policy](../../../SECURITY.md)
before step 4.

## Rehearse it

Before each stage, and every 90 days while one is open, stop new deployments with a
real install running. Record the time to the first refusal, that the install stayed
up, and that its data was unchanged.
