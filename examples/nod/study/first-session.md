# First Nod session acceptance script

Use this script to measure one owner's path from finding Nod to a reply from
their own installation, then back out again. Run the same nine steps against
the upstream server instructions (the manual baseline) and against the HoBo
edition, so the two can be compared step by step.

A session passes only when the installed instance answers a harmless challenge
typed during that session. **A green health check alone fails.** A container
status, a readiness probe or a sign-in page shows that the server started, and
says nothing about the model or the reply. No mailbox, payment or connected
app is needed.

## Before a run

- Prepare a clean, disposable Linux amd64 host with the tools and capacity
  listed under [Start the assistant](../README.md#start-the-assistant). The same
  host shape then suits both editions. It must hold no Nod images, volumes,
  checkout or earlier owner credentials. Preparing it is not part of the run.
  Count any tool installed after `landing` begins.
- Check that containers on the host reach the internet directly. Upstream's
  image build fails behind a proxy that re-signs HTTPS traffic, because the
  images do not trust its certificate.
- For the manual baseline, follow the upstream
  [self-hosting guide](https://nod.n8n.io/docs/deploy/self-host/) and take its
  source build in all three runs. Upstream's prebuilt bundles expire after 14
  days, so later runs may not be able to repeat them.
- For the HoBo edition, follow [Start the assistant](../README.md#start-the-assistant).
- In both editions, open Nod from another computer through the documented SSH
  tunnel, with a fresh browser profile.
- Write down the edition, the installed source commit, the run date, the host's
  CPU and memory, and the model. Use the same model connection in every run you
  compare.
- Get approval before using a paid host or a hosted model account.

## Steps

Take the steps in order. The step names are identifiers, so use them unchanged
in notes and tools. At the first step that cannot pass, record the blocker and
go straight to `teardown`.

| Step | What the owner does | Pass condition |
| --- | --- | --- |
| `landing` | Opens the edition's instructions from its public page. | Names what will be installed and where it will run, without help. |
| `review` | Reads the host cost, the model cost and where messages go, then confirms. | States all three before anything is installed. An unknown cost is stated as unknown. |
| `server` | Installs the private server. | The installed instance asks for sign-in, and its address cannot be reached publicly without the owner's approval. |
| `access` | Signs in as the owner. | The signed-in Nod interface opens. A request without the credential is refused. |
| `model` | Connects a model, or selects the bundled local one. | Nod shows the chosen model as connected. |
| `prompt` | Types a new challenge in Nod's own web app. | The challenge was made up during this run and is sent from the signed-in interface. |
| `reply` | Waits for the answer. | A new reply from this instance contains the three challenge words. Extra words are allowed. |
| `reopen` | Closes the browser window, then opens the same address again. | The challenge and its reply are still there. |
| `teardown` | Stops the installation and removes the disposable host. | The address no longer answers, the host and its volumes are gone, and any charge started for this run is confirmed ended. A model plan the owner already had stays as it was. |

For the challenge, pick three unrelated everyday words when you reach `prompt`
and ask: “Repeat these three words, then add one of your own.” Never reuse the
words from another run or an example. A saved, seeded or replayed reply fails
`reply`, and so does an error message.

For the HoBo edition, the
[browser acceptance harness](../README.md#prove-a-real-conversation-in-the-browser)
can time and grade `server` to `reopen`. It asks for three errands instead of
three words and needs a stricter reply, so do not compare its replies or reply
times with this script's challenge.

## What to record at each step

Keep these fields separate. Do not fold one into another or report only a total.

| Field | How to count it |
| --- | --- |
| Terminal commands | Each command entered in a terminal, on the server or on the owner's computer. Commands joined on one line count one each. |
| Credential handling | Each time a person creates, reveals, copies or enters a credential. A command that reveals one also counts as a terminal command. Never record the value. |
| Infrastructure time | From the confirmed `review` until `server` passes, including downloads and builds. |
| Model sign-in | From the signed-in interface at `access` until `model` passes. |
| Model wait | From sending the challenge at `prompt` until the reply at `reply` is complete. |
| Configuration edits | Each configuration file changed by hand, such as `.env`. Count a file again if it is changed again later. |
| Errors | Each failed command, error message or retry, with the step name. |
| Blocker | The step that could not pass and the observed reason. |

Times are elapsed milliseconds. The [first-use reducer](../src/first-use.ts)
takes its own event names. Record one when the matching step passes:

| Step | First-use event |
| --- | --- |
| `review` | `review-confirmed` |
| `server` | `server-ready` |
| `access` | `owner-accessed` |
| `model` | `model-connected` |
| `reply` | `first-reply` |

The other steps have no event. The reducer's reply wait starts when the model
connects, so it also includes the time spent typing. Report model wait from
this script separately.

Copy this sheet for each run. A dash marks a field that does not apply to the step.

| Step | Result | Terminal commands | Credential handling | Configuration edits | Infrastructure time | Model sign-in | Model wait | Errors | Blocker |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `landing` | not run | | | | — | — | — | | |
| `review` | not run | | | | — | — | — | | |
| `server` | not run | | | | | — | — | | |
| `access` | not run | | | | — | — | — | | |
| `model` | not run | | | | — | | — | | |
| `prompt` | not run | | | | — | — | — | | |
| `reply` | not run | | | | — | — | | | |
| `reopen` | not run | | | | — | — | — | | |
| `teardown` | not run | | | | — | — | — | | |

Record each result as `pass`, `fail`, `blocked` or `not run`. Steps skipped
after a failed or blocked one stay `not run`. Every run finishes `teardown`.
Keep names, conversation content, host addresses and credentials out of the
sheet.

## Manual baseline

The baseline needs three clean runs of the upstream instructions. None is
complete, so there is no baseline to compare against yet. Earlier local HoBo
installs do not count here, because they did not follow the upstream
instructions.

| Run | Status | Date | Source commit | Last step passed | Terminal commands | Credential handling | Configuration edits | Infrastructure time | Model sign-in | Model wait | Errors | Blocker |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | not run | | | | | | | | | | | |
| 2 | not run | | | | | | | | | | | |
| 3 | not run | | | | | | | | | | | |

For an incomplete run, set the status to `incomplete`, fill in the blocker and
leave the unreached fields empty. Never replace a missing value with zero, an
estimate or a target. Publish a median only when all three runs are complete.

### Attempts that do not count

An attempt on a host that breaks the conditions above goes here and does not
use up a run. When a complete run replaces an incomplete one in the table
above, move the incomplete one here too.

| Date | Source commit | Last step passed | Terminal commands | Credential handling | Configuration edits | Errors | Blocker |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-27 | `a15c6cf4` | `review` | 4 | 0 | 0 | 1 | `server`: the image build stopped with `SELF_SIGNED_CERT_IN_CHAIN`, because the host's HTTPS proxy re-signs traffic. |

A coding agent made this attempt in its own cloud container, with 4 CPUs and
15 GB of memory. The container also held a second upstream checkout, so it was
not clean. The build failed 14 seconds after the first command, before any Nod
container started. No model was connected and no challenge was sent. Afterwards
the checkouts, generated keys, images and build cache were removed. Trusting
the proxy would have meant changing upstream's build files, which measures
different instructions.

## Sources

Checked on December 23, 2026. These describe upstream's instructions and are
not measurements.

- [Self-hosting](https://nod.n8n.io/docs/deploy/self-host/), last updated
  December 14, 2026: host requirements, installation, the server token and
  access through an SSH tunnel.
- [Server operations](https://nod.n8n.io/docs/deploy/server-operations/), last
  updated December 21, 2026: stopping keeps the data, and deleting the volumes
  removes it. It gives no full uninstall procedure.
- [Model connections](https://nod.n8n.io/docs/connect/models/): plan sign-in
  and API keys.
