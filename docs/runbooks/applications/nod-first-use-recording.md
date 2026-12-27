---
type: Runbook
title: "Application runbook: record Nod's first use"
description: "Record one hosted Nod install from example to removal, time a second person on a new account, and check the files before they are published."
tags: [hobo, runbook, nod, recording, evidence]
---

# Record Nod's first use

**Status: not recorded.** Nobody has made this recording or followed the guide on a
new account. The [first-use guide](https://hobo-labs.github.io/HoBo/guide/nod/) says
so until a recording passes the check below.

The owner does this work. It needs a paid server, a model account with credit and a
second person. An agent must not rent the server, sign in or contact anyone.

## Before you start

- [ ] The rented-server option is open. `hobo offer` refuses it today. See
  [Rent a new server for Nod](../../../examples/nod/README.md#rent-a-new-server-for-nod).
- [ ] The `target` in
  [`public-release.json`](../../../examples/nod/src/public-release.json) names the
  bundle you will record. The page doesn't show a recording of another bundle.
  [Roll out Nod](./nod-rollout.md) explains the record.
- [ ] The guide's steps match the hosted path. They describe a local install today.
  Change them and raise the guide's version first.
- [ ] You have a new browser profile with no bookmarks, extensions or saved
  sign-ins, notifications are off, and all other windows are closed.
- [ ] You have made-up messages ready. Use no real names, plans or accounts.
- [ ] You have a private folder outside the repository. The repository is public, so
  committing a file publishes it.

## Steps that still need a terminal

The goal is no required terminal command and no edited configuration file. The
current path misses it. Count every command and don't hide one with a cut.

| Step | Own computer | Rented server, not open yet |
| --- | --- | --- |
| Example | None | None |
| Sign-in | Get and build HoBo | Get and build HoBo, `hobo login` |
| Price | None | `hobo offer` and the accept command it prints |
| Progress | `prepare.mts`, `hobo doctor`, `hobo up` | `hobo up`, then sign-in and install in the server's recovery console |
| Conversation | None | Set up a public address first |
| Reopen | None. Pausing needs `hobo down` and `hobo up` | None |
| Export | `backup run`, `export create` twice, `export retrieve` | The same, in the recovery console |
| Removal | `hobo down --delete` | `hobo down --delete` on your own computer |

On your own computer, the page of `hobo serve control` can replace the install
commands. It needs a HoBo sign-in. On December 26, 2026 the public sign-in service
answered `not-configured` at `https://hobo-ci.vercel.app/readyz`, so the page
couldn't open.

## Record

1. Write down the UTC time, the HoBo and Nod revisions and the bundle digest.
2. Record the eight steps of the guide in order, without skipping one.
3. Keep these off camera, and stop the recording while they are on screen:
   - passwords, sign-in values, recovery keys, one-time codes and sign-in links
   - your secret store, the DigitalOcean account pages and the model account pages
   - names, email addresses, phone numbers, payment details and invoices
   - server addresses, private host names and home folder paths
4. Note each cut: where it falls in the video, how long it really lasted and why.
   Waiting time counts. The video and its cuts must add up to the real elapsed time.
5. Remove the server. Check in DigitalOcean that it is gone and that charges ended.
6. Write down the UTC time again.

## Time a second person

Someone who has not used HoBo follows the published guide on a new account, without
help. Use the counting rules in the
[first session script](../../../examples/nod/study/first-session.md#what-to-record-at-each-step).

| Count | How |
| --- | --- |
| Actions | Each click, form entry, pasted value and command |
| Elapsed time | From opening the guide until removal is confirmed, waiting included |
| Errors | Each failed command, error message or retry |
| Terminal commands | Each command, including several on one line |
| Configuration edits | Each file changed by hand |
| Extra setup | Anything they needed that the guide didn't list, or that sits outside HoBo and Nod |

- Ask for permission first and keep their name, account and contact details out of
  every file.
- If they stop, record `finished` as `false` with the counts so far. Don't replace a
  missing number with zero or an estimate.
- Ask whether they saw the provider's terms and the cost limits before they paid.

## Prepare the files

Put these in the private folder, and nothing else:

| File | Content |
| --- | --- |
| `walkthrough.mp4` | The video without metadata, for example after `ffmpeg -i in.mp4 -map_metadata -1 -fflags +bitexact -c copy walkthrough.mp4` |
| `captions.vtt` | WebVTT captions with at least one in every step |
| `step-example.png` and so on | One image for each of `example`, `sign-in`, `price`, `progress`, `conversation`, `reopen`, `export` and `removal`, saved without metadata |
| `recording.json` | The record. [`first_use_recording.cue`](../../../apps/site/data-models/first_use_recording.cue) lists every field. |

Leave `walkthrough` out of `recording.json` until the second person is done. They
must follow the recorded guide version after the recording and before the review.
Only a hosted run counts. The record has no value for a local run, a simulation or a
mock-up.

## Review and check

1. Watch every frame of the video, including the browser's address bar. Listen to
   all the audio. Read the captions, transcript and image descriptions. Open every
   address in them.
2. If you find a secret, replace it at its source first. Then record again. Blurring
   is not enough.
3. Run the check from the repository root:

   ```sh
   pnpm --filter @hobo/site first-use:check /absolute/private/folder
   ```

   It prints the digest of each file the review doesn't cover. Add a digest to
   `review.files` only after you have reviewed that exact file. `review.record`
   covers everything in `recording.json` except the review itself.
4. Fix every problem it lists. It can't see what a frame shows or hear the audio, so
   a pass doesn't replace step 1.

## Publish and retest

1. Get the release review described in [Roll out Nod](./nod-rollout.md).
2. Copy the files to `apps/site/src/evidence/nod-first-use/` in a pull request. The
   site build runs the same check and fails if a file is missing or has changed.
3. Open the guide on a phone and a desktop. Play the video with captions.
4. Record again by the retest date, at most 30 days later. After that date, or when
   the guide, Nod or the bundle changes, the page stops showing the recording.

The offline example is separate. It appears only while `evidence.offline` in the
release record is verified for the same bundle. This recording doesn't prove it.
