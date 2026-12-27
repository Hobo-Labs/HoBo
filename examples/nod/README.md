# Chat with your own Nod assistant

Deploy [Nod](https://nod.n8n.io/), n8n’s personal assistant, as a single
[HoBo Bindle](src/bindle.ts). Open the native Nod interface and try asking it
to turn some meeting notes into a checklist. The model runs on your CPU.
You don’t need a hosted model account.

This local edition can chat and work with files. Its browser and workspace
have no network access, so web research, connected apps, external sites and
hosted models are unavailable. The sign-in page listens only on this machine’s
loopback interface unless you [give Nod a public address](#give-nod-a-public-address).
Use synthetic data when trying it out.

HoBo does not host Nod. New deployments on HoBo hosting are switched off in
[`src/public-release.json`](src/public-release.json), and
[the rollout runbook](../../docs/runbooks/applications/nod-rollout.md) lists what must
be proven first. Running Nod on your own computer, as this guide describes, is not
affected.

## Choose a model before buying hosting

For this local edition, start with the bundled CPU model on a host that
meets the requirements below. It needs no model account and a first reply
can take several minutes. For a future hosted pilot, verify an owner’s
eligible plan and a successful native Nod model check before approving
hosting. If a plan is ineligible, review a separately billed API option
the owner chooses or use the local edition. Keep the managed purchase
pending when neither path fits.

| Before you pay | ChatGPT Plus or Pro | Your own API account | The bundled model |
| --- | --- | --- | --- |
| What you need | Your own Plus or Pro plan. If an organization manages it, an admin must allow third-party apps. [Countries OpenAI supports](https://help.openai.com/en/articles/7947663-chatgpt-supported-countries) | A key from a model provider that Nod supports. [Providers in Nod](https://nod.n8n.io/docs/connect/models/) | A machine that meets the local edition’s requirements. No model account. [Local edition guide](https://github.com/Hobo-Labs/HoBo/blob/main/examples/nod/README.md#start-the-assistant) |
| Extra charges | OpenAI bills your plan. Nod uses what the plan already includes. | The provider bills you for each request. | No model bill. Replies can take several minutes. |
| Who receives your chats | OpenAI. | The provider you choose. | Only whoever runs the machine. |
| Where chats are processed | Unknown. OpenAI names servers in the United States and other countries. | Unknown. It depends on the provider. | On that machine. |
| Sign-in on a rented server | Unknown. Nod documents a Callback URL field for this. HoBo hasn’t tested it. | None. You paste the key in Nod. | None. |
| Usage limit | Unknown. See Settings → Usage in ChatGPT. | Unknown. Check your account’s quota and spending limit. | None. Speed depends on the machine. |
| Data policy | Unknown. OpenAI’s policy depends on where you live. It covers ChatGPT but not its API, and HoBo hasn’t confirmed which applies here. [OpenAI privacy policy, with US and EU versions](https://openai.com/policies/row-privacy-policy/) | Unknown. Read your provider’s terms before you send chats. | No model provider is involved. |
| Next step in Nod | Open Settings → Models, choose OpenAI, then Sign in with ChatGPT. | Open Settings → Models, choose the provider, then Use an API key. | Follow the local edition guide, then start a chat. |

[`src/model-paths.ts`](src/model-paths.ts) holds these facts. A test keeps this
table equal to that file, so change the file first. They come from Nod’s [model connection](https://nod.n8n.io/docs/connect/models/)
and [spending](https://nod.n8n.io/docs/use/spending/) docs and the OpenAI pages
linked in that file, read on December 23, 2026. HoBo has not signed in to a
ChatGPT plan from a remote server or used a paid connection, so it treats
those docs as upstream evidence, not as a live readiness result. No
sponsor-funded model connection is offered.

For a paper budget, assume ten owners, twenty turns per owner, 4,000 input
tokens and 1,000 output tokens per turn. That is 800,000 input and 200,000
output tokens. At the [Gemini 3.8 Flash paid rates](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.8-flash)
published on December 16, 2026, the cohort estimate is USD 1.35 through
December 31 and USD 2.70 from January 1, 2027. It uses standard text rates,
with no additional model attempts, caching, tools, or host costs. Count
thinking tokens within the output assumption. Verify current rates before
using these assumptions to compare plans.

Any future pilot allowance needs its own approval, per-owner authentication,
a request and cost limit, an expiry, and a way to revoke unused capacity.
Resolve provider terms and quota enforcement before use. An owner can choose
their own plan separately when the allowance ends.

## Know what stays on the server and what leaves it

Read this before you deploy. The [privacy notice](owner.md) repeats it inside
Nod.

| Topic | This local edition | A Nod server with the feature on |
| --- | --- | --- |
| Hosting operator | You, or whoever administers the host. They can read what Nod stores. | The same applies to a rented server. |
| Backups | HoBo makes them only when you [start a backup or a schedule](#back-up-nod). They are encrypted, contain conversations and credentials, and stay on your own hardware unless you choose otherwise. HoBo keeps the newest seven by default. | Nod’s `backup.sh` runs when the operator starts it. Its guide sets no retention period. |
| Selected model | Qwen3.5-2B on this host. Chats go to no other model. | A hosted model receives the conversation and what Nod reads for you. |
| Managed apps, such as Gmail | Unavailable. | Requests and results pass through n8n’s connection service and Composio by default. |
| Your own n8n | Unavailable. | Optional. Nod connects to the n8n address you approve. |
| Usage sharing | Off. HoBo sets `NOD_ANALYTICS_ENABLED=false`. | On for new owners. |
| Conversation traces | Off. HoBo leaves `NOD_TRACES_URL` empty. | Off for new owners. |

Onboarding asks only for email. Choose **Continue without email** to skip it.
It does not ask for calendar or contacts. To review Nod’s choices, open
**Settings → Privacy & data**. **Share usage data** reads on for a new owner in
this edition, but the server setting still stops the data. There is no switch
for conversation traces, and the server refuses a request to turn them on.

The Nod defaults come from its [privacy guide](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/docs/src/content/docs/trust/privacy.md)
and [server operations guide](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/docs/src/content/docs/deploy/server-operations.md)
at the pinned revision, read on December 23, 2026. HoBo checked them that day
on one real installation of this edition, in a browser and in Nod’s database,
while recording the Nod server’s network traffic:

| Check | Result |
| --- | --- |
| New owner | Usage sharing was saved as on and traces as off. |
| HoBo’s settings | Through onboarding, a chat and two restarts, the server looked up and contacted only this edition’s own services. |
| The same Nod image with its own defaults, on a sealed network | It tried to reach PostHog, Nod’s usage service. With a trace token and traces switched on, it also tried to reach n8n. |
| Returning owner | Usage sharing stayed off, and later on, after `hobo down` and `hobo up`. Onboarding did not repeat and the chat was still there. |
| Skipping email | No account was connected and no message was sent or queued for sending. |

The check used a local file in place of an owner store and skipped HoBo
sign-in, so it does not cover those two steps. Treat the defaults of any other
revision as unknown until you read its guide.

## Start the assistant

Use a single-owner Linux amd64 machine with Docker Engine 28 or newer,
Compose v2 or newer, Git, tar, Node 24, pnpm 12.30.1 and a `hobo` CLI with local
container support. Building the images also needs the Docker Buildx plugin.
Use a CLI from the same HoBo revision as this directory or newer, because older
versions reject the approval that preparation writes. Allow 50 GB of free disk for the model, images and
builds. We recommend 16 GB RAM and at least four CPU cores. Keep port
4312 free.

These steps use a machine you already have. HoBo installs Nod there and does
not rent, bill or delete the machine. To have HoBo create the server, see
[Rent a new server for Nod](#rent-a-new-server-for-nod).

On a new Ubuntu 24.04 server, [`host-setup.sh`](host-setup.sh) installs
Docker Engine, Compose, Git, tar, Node and pnpm. Paste it into the provider’s
user data field when you create the server and it runs on first boot. You can
also run `sudo bash examples/nod/host-setup.sh` from the repository root.
Running it again changes nothing. It keeps tools that already meet the
requirements and stops with one next step if an existing tool or another
operating system would conflict. It opens no port and does not install the
`hobo` CLI. Accounts other than root need access to Docker.

1. Get the Bindle from the HoBo repository. If you already have the
   checkout, start at its root, skip the first two lines and run
   `git submodule update --init --depth 1`. The installed
   CLI handles deployment. This example also imports the workspace’s
   `@hobo/bindles` library, so install and build its dependencies once.

   ```sh
   git clone --depth 1 --recurse-submodules --shallow-submodules https://github.com/Hobo-Labs/HoBo.git
   cd HoBo
   pnpm --filter hobo-design --filter '@hobo/example-nod...' install --frozen-lockfile --ignore-scripts
   pnpm exec turbo run build --filter=@hobo/example-nod
   cd examples/nod
   ```

   No public `hobo` package is available yet. To use the CLI from this
   checkout, build it once from the repository root and put it on your `PATH`:

   ```sh
   pnpm --filter '@hobo/cli...' install --frozen-lockfile --ignore-scripts
   pnpm exec turbo run build --filter=@hobo/cli
   chmod +x apps/cli/dist/bin/hobo-launcher.js
   mkdir -p "$HOME/.local/bin"
   ln -s "$PWD/apps/cli/dist/bin/hobo-launcher.js" "$HOME/.local/bin/hobo"
   export PATH="$HOME/.local/bin:$PATH"
   hobo --help
   ```

   Review the [local services](local.compose.json) and
   [preparation script](prepare.mts). The restricted runtime proxy needs
   the host Docker socket. Docker administrators can access this installation,
   including its credentials. Use a dedicated host you control.
2. Connect your [owner store](../../docs/development/agent-tooling.md) for
   the absolute path to this directory, using HoBo MCP’s
   `choose_secret_store` with family `cd`. Sign in through your private
   owner channel. The store holds the sign-in token, database password
   and encryption key for this project.
3. Run `hobo serve control` from `examples/nod`, open the sign-in link it
   prints and choose **Install Nod**. The page says what the install does,
   shows each step and offers **Open my Nod** when it answers. Keep the command
   running until then. You can reload the page. If the command stops, run it
   again, open the new link and continue the same install. Then go to step 4.

   That page needs a HoBo sign-in. On December 26, 2026 HoBo's public sign-in
   service was not set up, and the command stopped with
   `HOBO_RELAY_LOGIN_UNREACHABLE`. If you see that, install from the terminal,
   which needs no HoBo account.

   To install from the terminal instead, run these commands from
   `examples/nod`. Use the same HoBo home and project directory for every
   command.

   ```sh
   export HOBO_HOME="${HOBO_HOME:-$HOME/.hobo}"
   node prepare.mts --approve-local --home "$HOBO_HOME"
   hobo doctor
   hobo up
   ```

   Preparation fetches the pinned Nod source, verifies the model and proxy,
   builds three images and records approval outside the project. You don’t
   need a separate Nod checkout, n8n installation or HoBo CD setup.
   Before a build it checks the architecture, the Docker, Compose and Buildx
   tools, free disk for the images still missing, and access to GitHub and
   Hugging Face for the downloads it needs. It stops with one next step if a
   check fails. If your firewall blocks outbound traffic by default, also allow
   Docker Hub, `ghcr.io` and the npm, Debian and PyPI hosts that the image
   builds use.
   If your network needs a proxy, set `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`
   before you run preparation with Node 24.14 or newer. The checks, downloads and image builds use them,
   and a proxy on this computer’s own loopback address works. Docker downloads
   base images itself, so also [set the proxy for the Docker daemon](https://docs.docker.com/engine/daemon/proxy/).
   A proxy that replaces TLS certificates is not supported, because the image
   builds do not trust its certificate.
   If a Docker or Git step fails, preparation shows the end of that tool’s own
   error with recognized credentials removed.
   `hobo doctor` then reports the host and which containers, networks and
   volumes HoBo would create, reuse or adopt. A first `hobo up` needs 10 GiB
   of free disk for the new volumes.
   The script prints the name of the sign-in entry. HoBo starts the services,
   creates the owner entries on first deployment and waits for readiness.
   Recheck the files and repeat preparation if the approved assets change.

   `hobo up` and `hobo down` need no HoBo account for this Nod, because
   preparation recorded your approval on this computer. They still open your
   owner store for Nod's credentials. If you configured a broker, Camp, cloud
   target or OIDC issuer, they ask you to sign in to HoBo first. See
   [Local containers without a hosted sign-in](../../apps/cli/README.md#local-containers-without-a-hosted-sign-in).

4. On the page of `hobo serve control`, choose **Get sign-in value**, then
   **Show it once** and **Copy**. If you installed from the terminal, run
   `hobo serve control` from `examples/nod` and open its sign-in link first.
   Choose **Open my Nod** and paste the value into Nod’s own form. The page
   shows the value once, for one minute. HoBo reads it from your owner store at
   that moment and puts it in no link, file or log. Keep it out of chat and the
   terminal, and clear your clipboard afterwards. Finish onboarding without
   connecting an account. The local **Qwen3.5-2B** model is already selected, so Nod does
   not ask you to choose one.

   If the page can't open, go to `http://127.0.0.1:4312` and paste the value from
   your own owner store. Preparation printed the name of its entry.
5. Ask “Which meeting is earlier, Friday at 4 pm or Friday at 2 pm?”
   Expect 2 pm. Reload the page and check that the conversation persists.
   The first answer can take several minutes on CPU. This small model can make
   mistakes. Review answers before relying on them.

Run `hobo down` in the same directory to stop the services. The five named
volumes keep conversations, files, installed tools and browser data.
Run `hobo up` again to resume. [Back up Nod](#back-up-nod) before you change
or delete anything, and keep your original owner entries. A different project
path identifies a new installation. If credentials are missing, do not create
new ones. See
[Recover an interrupted or incomplete setup](#recover-an-interrupted-or-incomplete-setup).

HoBo refuses a volume that it did not create. If you restored a volume
yourself, approve it by name during preparation. Repeat `--adopt` for each one:

```sh
node prepare.mts --approve-local --home "$HOBO_HOME" --adopt postgres-data
```

The names are the volume keys in [local.compose.json](local.compose.json).
Later preparations keep this approval. A new `--adopt` list replaces it, and
`--adopt ""` clears it.
Restore the matching owner entries first, because HoBo creates no new
credentials for existing data. The deployment receipt records adopted
volumes separately, and `hobo down` keeps every volume.

To delete this Nod and its data, run `hobo down --delete --what-if` in the same
directory. It lists what would go and what would stay, and changes nothing. Then
run `hobo down --delete` in your own terminal and type the phrase it shows. HoBo
deletes the containers, networks and volumes it created. It keeps adopted
volumes, and it names each item that stays with who holds it, when it ends and
what it costs. For Nod these can be backups, exports, copies of both, retained
bundles, downloaded files and a folder that an upgrade used. With a
[public address](#give-nod-a-public-address), its container, certificate and DNS
records stay too. [Back up Nod](#back-up-nod) first if you may want the data
again. If the deletion is interrupted, run the same command again. This edition
has no model account to cancel.

### Replace the sign-in token

You never edit an environment file for this installation. To replace the
sign-in token, run this command in `examples/nod`:

```sh
hobo up --rotate-access
```

HoBo saves a new token in your owner store and restarts the services with it.
The database password, encryption key and volumes stay the same. The old token
stops working once the restart finishes, and every browser that is signed in
with it is signed out. Conversations and saved Vault credentials stay. Choose
**Get sign-in value** on the page of `hobo serve control` again to sign in with
the new token. If the restart fails, run `hobo up` to apply the saved token.

Do this when you lose a device that was signed in. Nod’s cookie holds the
token, so only a new token ends a session on a device you no longer have.

If you prepared this installation before the option existed, stop it with
`hobo down`, repeat preparation and run `hobo up` first.

### Recover an interrupted or incomplete setup

| What `hobo up` reports | What to do |
| --- | --- |
| It is continuing setup with saved credentials | Let it finish. If you are restoring a backup, run `hobo down` and restore the volumes before you use Nod. |
| `setup_unfinished` | Nothing was stored yet. Check the owner store, then run `hobo up` again. |
| `restore_required` | Your data is still there but its key is missing. Reconnect the original owner store and recover the entries from its history. A new key cannot read the old data. |
| `access_missing` | Only the sign-in token is missing. Restore it, or run `hobo up --rotate-access`. |
| `access_unconfirmed` | The owner store did not confirm the new token. Check the store, then run `hobo up`. |
| `access_unapplied` | The new token is saved but the services did not start. Fix the cause it reports, then run `hobo up`. |

Each result names the owner entries to check and never prints their values.

## Rent a new server for Nod

**This option is not available yet.** `hobo offer` refuses it until the
DigitalOcean driver has passed a check on a live account. No live server has
been created with it. The sign-in and install in step 5 were tested in a local
Ubuntu 24.04 container without a browser, not on a rented server.

The [recipe](src/recipes.ts) describes one new server in your own DigitalOcean
account: 8 virtual CPUs and 16 GB of memory in New York, for 24 hours, with a
limit of USD 5. The limit is not DigitalOcean's price. HoBo reads the current
price before it creates a server. Anyone can reach ports 80 and 443 on the
server, which Nod's public address needs. Every other inbound port is closed.
The recipe appears only in a checkout of the public HoBo repository whose commit
is on GitHub, because the server downloads that commit.

1. Connect your owner store as in [Start the assistant](#start-the-assistant)
   and keep a DigitalOcean API token there as `DIGITALOCEAN_TOKEN`. It must be
   Infisical, because 1Password and Bitwarden would need one of your store
   credentials on the server. Then set `HOBO_OIDC_ISSUER` to an OpenID Connect
   issuer with device sign-in that Infisical can reach over HTTPS, and run
   `hobo login`.
2. From `examples/nod`, run `hobo offer recipe.nod.dedicated-server/v1`, read
   the terms and run the accept command it prints.
3. Run `hobo up`. It first prepares a sign-in for the server and stops before it
   rents anything if it cannot. At the end it prints `export` lines for step 5.
   They hold no secret, and `hobo status` shows them again. If `hobo up` is
   interrupted, run it again. It continues with the same server. Stay on the same
   commit until it finishes. After a commit or
   `git pull` the accepted offer no longer matches, so `hobo up` refuses and
   names the server you already have.
4. On first boot the server installs Docker, Node, this repository and the `hobo`
   CLI. The firewall blocks SSH and HoBo adds no SSH key, so open the server’s
   Recovery Console in DigitalOcean. When
   `/var/lib/hobo-nod/ready` exists, setup is done. If
   `/var/lib/hobo-nod/failed` exists, read `setup.log` beside it.
5. In that console, open `/opt/hobo/examples/nod` and paste the `export` lines.
   Then sign in and install:

   ```sh
   export HOBO_HOME="${HOBO_HOME:-$HOME/.hobo}"
   hobo login
   node prepare.mts --approve-local --home "$HOBO_HOME"
   hobo doctor
   hobo up
   ```

   `hobo login` shows an address and a code. Approve it on your phone or
   computer with the account you used in step 1. HoBo asks again only after that
   sign-in expires. If it expires during preparation, run `hobo login` again
   before `hobo up`. Your store sign-in never reaches the server. The server can
   read only its own Infisical project. In a new console session, paste the
   lines again. `hobo login --logout` ends the sign-in on the server.
6. There is no SSH tunnel to this server, so
   [give Nod a public address](#give-nod-a-public-address) to open it in a
   browser. DigitalOcean shows the server’s public IP address for the DNS record.

DigitalOcean bills the server until it is deleted, also after the 24 hours and
while it is switched off. [Back up Nod](#back-up-nod), copy the backup off the
server, then run `hobo down --delete` on the computer where you ran `hobo up`.
It asks you to type a phrase, then deletes the server and everything on it. It
also names the Infisical project and machine identity it made for the server.
Delete the identity in Infisical. **Keep the project while you keep a backup
from this server.** The backup's key is only there, and nobody can open the
backup without it.

## Open Nod from another computer

The Bindle leaves port 4311 free for a separate private preview. It starts
no public listener or pairing service. To use your own computer with a
remote station, first start the Bindle there. If you have SSH access, run
the following command **on your computer**. Replace `owner@station` with
your SSH destination and verify the station’s host key.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4312:127.0.0.1:4312 -L 127.0.0.1:8790:127.0.0.1:8790 owner@station
```

Port 8790 carries the page of `hobo serve control`. Run that command on the
station in an SSH terminal and open its sign-in link in your browser. The owner
store signs you in on the station, as it does for `hobo up`. If its sign-in needs
a browser that the station does not have, copy the value of the entry that ends
in `_NOD_AUTH_TOKEN` from your owner store instead.

Confirm that SSH connected and the forward succeeded **before opening
Nod**. If the port is busy, another program could receive your browser’s
cookies. Cookies for `127.0.0.1` can travel across ports. Use a fresh,
dedicated browser profile, open [Nod](http://127.0.0.1:4312/) and sign in
as in step 4 of [Start the assistant](#start-the-assistant). Choose
**Get sign-in value** again for each device. The value is the same one until you
[replace it](#replace-the-sign-in-token).
With a [public address](#give-nod-a-public-address) you forward only port 8790,
and **Open my Nod** opens that address. To sign in on a phone, move the value there
with a password manager that both devices use. When finished, sign out, clear the profile’s site data and
close the browser before stopping the tunnel with Ctrl+C.

Nod checks the request host and origin. A public port forward or a preview
that simply passes its own hostname to Nod can fail even when the Bindle
is healthy. Never publish the port or share the owner token. A private
preview gateway must authenticate the owner, enforce its own origin before
forwarding requests and preserve streamed responses. An authenticated
browser has full access to the assistant.

## Give Nod a public address

Nod stays on loopback until you name a base domain that you control. There is no
default domain, and HoBo neither buys one nor changes your DNS. The server needs
a public address with ports 80 and 443 open and unused.

1. Prepare Nod with the base domain. Use a hostname only, without a scheme,
   path or port:

   ```sh
   node prepare.mts --approve-local --home "$HOBO_HOME" --base-domain nod.example.com
   ```

   HoBo gives this HoBo home its own random host under that domain, such as
   `nod-1f2e3d4c5b6a79880716.nod.example.com`, and prints two DNS records. If the
   host already has a `_hobo.` TXT record from someone else, or DNS does not
   answer, preparation stops and approves nothing.
2. Create both records at your DNS provider. The TXT record shows that the host
   is yours. The A or AAAA record points it at this server.
3. Apply the approval and open the address. `hobo down` is needed only if Nod is
   running, because a running Nod keeps its earlier address:

   ```sh
   hobo down
   hobo up
   node src/public-proxy.mts start --home "$HOBO_HOME"
   ```

`start` runs a pinned [Caddy](https://caddyserver.com/) container next to the
Bindle. Caddy gets and renews the certificate, keeps the requested host and
passes streamed replies and WebSocket upgrades to Nod on 127.0.0.1. It forwards
only while Nod’s own sign-in check answers there. `hobo down` does not stop
Caddy, so run `node src/public-proxy.mts stop` before you retire or remove Nod.
The Bindle still publishes no public port. Caddy serves this one host, and its
request logs are off, so no URL, referrer or credential is logged. Enter the
sign-in token only in Nod’s form, never in an address.

`node src/public-proxy.mts check --home "$HOBO_HOME"` reports **Ready** only
when all of this holds, and otherwise says what to fix:

- DNS answers, and the TXT record belongs to this HoBo home.
- Every A and AAAA address answers on port 443.
- The certificate is current, names this exact host and leads to a trusted
  authority.
- This installation answers, and Nod accepts exactly this origin and asks for
  sign-in.

The [operations page](#show-nod-on-the-operations-page) and
[local status](#check-local-readiness) run the same check, and offer the address
only while it passes. The check runs on the server itself. If your router cannot
reach its own public address, it reports a failure although other networks work.
Open the address from another network to confirm.

Running any step again keeps the host, the certificate and Nod’s volumes. Later
preparations, an upgrade and its recovery folder keep the address too. While it
is active Nod refuses `http://127.0.0.1:4312/`, so the SSH tunnel above does not
work. To return to loopback, run `node src/public-proxy.mts stop`, prepare with
`--base-domain ""`, then run `hobo down` and `hobo up`. HoBo remembers the host
for later. Remove the DNS records yourself.

To use a private certificate authority with ACME, add `--acme-directory` with its
directory URL and `--acme-root` with a PEM file of the root that signs both the
directory’s certificate and yours. Every browser must trust that root. Later
preparations keep the authority. To go back to a public one, prepare with the
base domain and `--acme-directory ""`.

The address record follows [`nod_address.proto`](data-models/nod_address.proto)
and [`nod_address.cue`](data-models/nod_address.cue). The
[address tests](test/public-address.test.ts) hold each refusal in place.

## Upgrade from port 4311

Sign out of the old installation and clear its site data before retiring
the old address. Run `hobo down` before updating the project. Keep the same
directory, HoBo home, owner store and volumes. Review the changed files,
install and build again as in step 1, repeat preparation to approve the
new relay and service configuration,
then run `hobo doctor` and `hobo up`. Update bookmarks and private forwarding
targets to port 4312. Sign in again and check that your history is present.

## Move an earlier installation to isolated networks

Installations prepared before December 27, 2026 let every account on the
computer open Nod’s database, model and Docker proxy by container address.
`hobo up` refuses them once you update, until their networks are created again.

1. Run `hobo down` in the directory of your Nod.
2. Update the checkout, then install and build again as in step 1 of
   [Start the assistant](#start-the-assistant).
3. Repeat preparation with the same options as before, to approve the new
   service configuration.
4. Run `hobo doctor`, then `hobo up`.

Your conversations, files and owner entries stay. Nod is unavailable from step 1
to step 4.

## Use a prepared machine offline

If you already have trusted local images from the pinned build, supply the
original model file and the pinned upstream proxy. This mode verifies assets
without pulling images, downloading files or rebuilding. The model stays in
place and must be readable by UID 1000.

```sh
node prepare.mts --approve-local --home "$HOBO_HOME" --offline \
  --model /opt/models/Qwen3.5-2B-Q4_K_M.gguf \
  --proxy /opt/nod/deployment/self-host/docker-proxy.mjs
hobo up
```

## Keep a copy that outlives upstream

Upstream build artifacts expire, and a rebuild gives new image digests. Keep
a retained bundle so any later host can install exactly what you installed.
Retained bundles need Docker’s containerd image store, the default for new
Docker Engine 29 installations. Preparation stops if the host uses another
store.

Add `--retain` to a normal preparation to build and retain a bundle:

```sh
node prepare.mts --approve-local --home "$HOBO_HOME" --retain
```

The store stays on your own hardware, in `retained/nod` inside the HoBo
home. HoBo never uploads it. To use another disk, replace `--retain` with
`--store <absolute path>`.

External storage is your choice. Mount it yourself, then add
`--external-store` to each command that uses the store. Without that flag,
HoBo accepts only filesystems it recognizes as local. It refuses network,
cloud, FUSE, overlay and other layered mounts, including a NAS you own. A
remote disk that appears as a local block device, such as iSCSI or a cloud
server’s volume, cannot be told apart from a local one.

The store holds the source archive, all six images, the proxy, the model,
upstream’s `LICENSE` and `NOTICE`, and a manifest. The manifest records the
revision, source tree, architecture, image digests, checksums and a
provenance statement. The statement is unsigned and describes your own
build. The command prints the bundle identity as `sha256:<hex>`, its size and
the time taken to fetch and build from upstream. Record the identity somewhere
other than the store, because it is what later hosts trust.

To install on another host, copy the store there and name the bundle:

```sh
node prepare.mts --approve-local --home "$HOBO_HOME" \
  --store <absolute path> --bundle sha256:<hex>
hobo up
```

If that host has no store of its own, you can copy yours to `retained/nod` in
its HoBo home and omit `--store`. Never copy over an existing store, because
that replaces its record of bundles and backups.

This never contacts upstream. It checks everything it will use before it
copies an asset or loads an image, then confirms that Docker reports the
recorded digests. It stops if the bundle is for another release or
architecture, lacks its provenance or notices, or has a damaged or missing
file. There is no fallback to a newer build. Images already on the host are
reused, so repeating the command is quick. Each run prints the bytes read, the
time and how many images were loaded. Allow free space in the HoBo home for a
second copy of the bundle while it is checked.

Linux arm64 is unavailable until an arm64 build is independently verified.

### Keep bundles for your backups

A backup can only be restored with the bundle it was made on. Record each
backup by the SHA-256 of its archive. From `examples/nod`, add
`--home "$HOBO_HOME"`, or `--store <absolute path>` if you chose another
place, to:

| Command | What it does |
| --- | --- |
| `node src/retained.mts list` | Lists bundles and the backups that need them. |
| `node src/retained.mts verify --bundle <id>` | Checks every retained file against its checksum. |
| `node src/retained.mts keep --bundle <id> --backup <sha256>` | Verifies the bundle and keeps it for this backup. |
| `node src/retained.mts release --backup <sha256>` | Records that the backup is gone. |
| `node src/retained.mts forget --bundle <id>` | Deletes a bundle. Refuses while a backup needs it. |
| `node src/retained.mts clean` | Deletes files left by an interrupted run. |

`list` and `verify` also work on a store mounted read-only. The backup command
prints the SHA-256 of each archive but does not record it here. A bundle without a recorded backup can be deleted with
`forget`. Include the store in your own backups.

## Back up Nod

One backup holds everything a restore needs: the database, Nod's files,
workspace files, installed tools, browser data, settings with their generated
keys, the exact source revision and a completion marker. HoBo runs Nod's own
`backup.sh`, checks it against a pinned checksum, and encrypts the result.

Start Nod with `hobo up`. From `examples/nod`, run:

```sh
pnpm --silent backup run --home "$HOBO_HOME"
```

HoBo asks you to sign in to your owner store. It waits up to 10 minutes for Nod
to finish its current reply or task, then pauses Nod. Nod is unavailable while
its data is copied. The same services that ran before run again afterwards,
whether or not the backup worked. A backup of a new installation took 27
seconds in one test, with Nod unavailable for at most 20.2 seconds. More data
takes longer.

| Command | What it does |
| --- | --- |
| `backup run` | Makes one backup now. |
| `backup schedule` | Makes a backup every 24 hours for as long as the command runs. |
| `backup copy --copy-to <place>` | Copies the newest backup to another place. |
| `backup verify` | Decrypts and checks every backup. With `--copy-to`, it also reads back every copy there. |
| `backup restore --archive <file>` | [Restores one backup](#restore-nod-from-a-backup) into an empty installation, then checks the running copy. |
| `backup report` | Shows the recorded results, if this Nod is yours. It asks for no sign-in. |

Add these options when you need them:

- `--retain <number>` keeps that many backups in each place. Give it to
  `backup run` or `backup schedule`. Later commands use the same number. The
  first default is 7. An old backup is deleted only after a newer one is
  checked.
- `--every-hours <number>` changes the schedule.
- `--wait-minutes <number>` changes how long HoBo waits for Nod to finish.
- `--copy-to <place>` also copies each new backup.
- `--backup-script <path>` uses a `backup.sh` that you already have, for a host
  without internet access. It must match the pinned checksum.

The schedule stops when its terminal closes or the computer restarts. Run it
as a service of your own account if it must continue. It is signed in only
once, at the start. After a failed backup it tries again in 15 minutes. If
backups keep failing after Nod was paused, it waits twice as long each time, up
to the time between two backups.

### Keep the key apart from the backups

Backups are in `backups/nod` inside the HoBo home. Each is one encrypted file.
Its key is the owner entry that ends in `_NOD_BACKUP_KEY`. The key is never in
the backup or on this computer's disk. Without it, nobody can open a backup,
including you, so make sure you can recover your owner store from another
computer. HoBo creates a key only for a first backup. It refuses while it finds
backups that need the missing one, here or in the place you give with
`--copy-to`.

While Nod is paused, unencrypted copies of its files are in a private folder in
the HoBo home. They contain no generated keys. HoBo deletes them at the end, or
at the next backup if the computer stopped. Allow free disk space for twice the
size of Nod's data. HoBo checks this before it pauses Nod.

### Keep a copy somewhere else

A backup on the same disk does not survive the loss of that disk. Give
`--copy-to` one of these places:

- An absolute path to a private folder on another disk of this computer. HoBo
  refuses a folder on the same file system. It cannot tell whether two
  partitions share one disk, so choose the other disk yourself.
- `ssh://owner@host/absolute/folder` for another computer. Add
  `--external-store`, because HoBo cannot tell who owns that computer. You must
  be able to connect without a password prompt, and its host key must already
  be known.

A mounted network folder also needs `--external-store`. Only encrypted files
are sent. HoBo reads each copy back and decrypts it before it counts as a copy.
Files there are readable only by the account that owns the folder. If a copy is
cut off, the backup on this computer stays and the command fails. Run
`backup copy` to try again.

### Read the results

`backup report` lists the time, size and SHA-256 of the last backup, how long
Nod was unavailable at most, how many backups are kept, when the next is due,
the last copy, and the last failed backup and copy. A result that HoBo did not
see is `unknown`.

The page of `hobo serve control` shows the last result too. One alert opens when
the last recorded backup failed, and closes when the next one completes.
**Completed** there means that the backup was read back and checked. A tested
restore has its own time, in the installation that you restored to.

Some problems raise no alert, so also check the time of the last completed
backup:

- a command that stops before it opens the backups, for example without a
  sign-in or without the key of earlier backups
- a backup cut off by a crash or power loss, or a failure that a full disk kept
  HoBo from recording
- less than about 10 MB free in the temporary folder, which the page needs to
  read the result
- a schedule that no longer runs
- a failed other copy, which only `backup report` shows

`Last verified restore` stays `unknown` until a restore is tested. A checked
backup is complete and unaltered, but that does not prove that Nod starts from
it. [Restore a backup](#restore-nod-from-a-backup) to find out.

### When HoBo refuses

HoBo backs up only the installation that it started, with its bundled database.
It stops before it pauses Nod if the server uses an external `DATABASE_URL` or
other settings than you approved, or if your shell sets one of Nod's secrets,
`DATABASE_URL`, or a Docker or Compose override. It names the setting and never
shows its value. For an external database, use your provider's backup.

## Restore Nod from a backup

A restore brings back one backup with its conversations, workspace files,
browser data and Vault. It never writes into an installation that already has
data. You need the encrypted backup file, the `examples/nod` folder of the same
HoBo revision, and the owner store that holds the `_NOD_BACKUP_KEY` entry.

1. Stop the original Nod with `hobo down` and write down the time. If its
   computer is lost, make sure that it cannot start again.
2. On the new computer, [prepare Nod](#start-the-assistant), but do not run
   `hobo up`. On the same computer, prepare it in another checkout of this
   repository, not in a copied folder.
3. From `examples/nod` there, load the backup:

   ```sh
   pnpm --silent backup restore --home "$HOBO_HOME" \
     --archive /absolute/path/backup.nod \
     --source-stopped 2026-01-31T09:30:00Z
   ```

4. Start Nod with `hobo up`.
5. Run the command from step 3 again. HoBo now checks the running copy and
   records a verified restore.
6. Sign in with the new token, from the owner entry that ends in
   `_NOD_AUTH_TOKEN`. Open a conversation, a workspace file and a Vault item
   that you know.

`--archive` also takes `ssh://owner@host/absolute/folder/backup.nod`.
`--source-stopped` is the time in UTC, as `date -u +%FT%TZ` prints it. Give
`unknown` if you cannot tell.
`--restore-script <path>` uses a `restore.sh` that you already have, for a
computer without internet access. It must match the pinned checksum.

### What happens in which order

HoBo decrypts and checks the whole backup first. It then checks the revision,
the free disk space and that the project is empty. Only then does it run Nod's
own `restore.sh`. It opens every protected value with the saved Vault key before
it saves the Vault key and the database password in your owner store. Nod and
its schedules do not run during any of this.

The original sign-in token is never saved. The restored Nod gets a new one, and
step 5 fails if the old one still works. To replace the token again later, run
`hobo up --rotate-access`. This edition has no TLS certificate to restore. If
you put a proxy with TLS in front of Nod, issue a new certificate on the new
computer instead of copying the old key.

A schedule that came due since the backup runs once, late, when Nod starts. If
you do not want that, open **Scheduled** right after step 4.

Files are decrypted into a private folder in the HoBo home while the restore
runs, and are then deleted. The generated keys are never written to that
folder.

### Only one copy runs

Schedules in two copies would both act. After step 3, `hobo up` refuses to start
the original, or any earlier restored copy, that uses the same owner store. It
reports `restored_elsewhere`. HoBo cannot stop a copy that is already running
on another computer, so step 1 is yours.

To go back to the original, back up the copy that ran last and restore that
backup into a new project folder. If a restore went wrong and you want the
original as it was, stop every restored copy, remove the owner entry that
`restored_elsewhere` names, and run `hobo up` in the original folder. Work done
in one copy is never added to another.

### When a restore stops

| What HoBo finds | What to do |
| --- | --- |
| The key entry is missing, or the key does not open the backup | Connect the original owner store, or recover the entry from its history. |
| The backup is cut off or altered | Use another copy. `backup verify` shows which ones are intact. |
| Another Nod revision | Use the `examples/nod` folder of the revision that the message names. |
| Containers or data in this project | Restore into a new project folder. HoBo changes nothing. |
| The original still has services on this computer | Run `hobo down` in its folder. |
| `restore_unfinished` from `hobo up` | A restore was cut off. Run the restore command again. It first removes what the earlier one loaded. |

Each of these stops before Nod can be opened. After any failure, run the same
command again.

### Recovery time and targets

`backup report` shows what the last verified restore observed: the age of the
newest recovered change, the time to load the data, the whole recovery time, how
long Nod was unavailable, how much was checked, and how many temporary
containers were left. A value that HoBo did not see is `unknown`.

On December 24, 2026, two backups of one installation were restored to empty
projects. Docker, the images and the model were already prepared. The second
Docker service had its own empty data folder, but it ran on the same computer. A
restore on a separate computer is not tested yet.

| Observed | First backup | Second backup, after a cut-off restore |
| --- | --- | --- |
| Loading the data | 14.9 s | 14.4 s |
| Whole recovery, including `hobo up` and the check | 88.0 s | 93.7 s |
| Age of the newest recovered change at the check | 530.4 s | 625.2 s |
| Nod unavailable, at most | 156.0 s | 286.2 s |
| Temporary containers left | 0 | 0 |

Those backups held six messages or fewer, one Vault login and one note. More
data takes longer.

These are proposed targets, not promises:

| Target | Proposed value |
| --- | --- |
| Whole recovery on a prepared computer | 1 hour |
| Age of the newest recovered change, with `backup schedule` | 24 hours |

## Export Nod to a computer without HoBo

An export lets you run your Nod somewhere else with Nod's own tools. It holds
the newest backup in the form that Nod's `restore.sh` reads, the exact source
revision, checksums, Nod's license and notices, and a `RESTORE.md` with every
step. Restoring it needs no HoBo files or account.

The export contains no Nod software. `RESTORE.md` names the public source and
revision to download instead.

Run these commands from `examples/nod`. Every command except `export report`
asks you to sign in to your owner store. Nod keeps running and nothing in it
changes.

1. [Make a backup](#back-up-nod), if the newest one is too old.
2. See what would be exported:

   ```sh
   pnpm --silent export create --home "$HOBO_HOME"
   ```

3. Run the command that it prints. Its `--approve` value belongs to that one
   backup, so a newer backup needs a new approval.
4. Copy the export to a folder that you choose:

   ```sh
   pnpm --silent export retrieve --home "$HOBO_HOME" \
     --export <ID> --to /absolute/folder
   ```

   `--to` also takes `ssh://owner@host/absolute/folder` with
   `--external-store`. SSH encrypts the transfer, and you must be able to
   connect without a password prompt. HoBo refuses web addresses and never
   creates a link.
5. Open your owner store yourself and find the recovery key, in the entry that
   the first command named. It ends in `_NOD_EXPORT_` and the ID. HoBo never
   shows it or writes it to disk. Keep it apart from the export.
6. Follow `RESTORE.md` on the new computer. Leave the new Nod stopped until
   you switch, because two running copies both act on your schedules.

| Command | What it does |
| --- | --- |
| `export create` | Shows what would be exported. With `--approve`, makes the export. |
| `export retrieve` | Checks the key, the expiry and the file, copies the export and reads the copy back. |
| `export revoke --export <ID>` | Deletes the export here and replaces its recovery key. |
| `export report` | Lists each export with every retrieval, refusal and revocation, if this Nod is yours. It asks for no sign-in. |

An export can be retrieved for 24 hours. `--valid-hours <number>` changes this,
up to 168. After that, the next export command deletes the file. It also
replaces the key if nobody retrieved the export. For a computer without internet
access, `--notices <folder>` uses a `LICENSE` and a `NOTICE` that you already
have. They must match the pinned checksums.

Another person who signs in to their own owner store gets nothing, because the
key is only in yours. Each export has its own key, so the key of your backups
never leaves your owner store.

Revoke an export as soon as you have restored it. A copy that you retrieved then
no longer opens with the entry in your owner store. HoBo cannot recall a copy
that someone already unpacked, or an old key that they wrote down. Many secret
stores also keep earlier values, so delete the entry's history there.

The exported Nod gets a new sign-in token and database password. It keeps the
Vault key, because that key opens your saved credentials. The local model and
its settings are not included, so connect a model after you switch.

`RESTORE.md` also explains how to replace access, turn off the old Nod and check
for remaining charges.

## What runs locally

The [Nod server](https://github.com/n8n-io/nod/tree/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5)
uses Postgres and controls the browser and workspace through upstream’s
[restricted Docker proxy](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/deployment/self-host/docker-proxy.mjs).
Only that proxy mounts the socket. Its allowlist enforces the restriction.
The [service tests](test/nod.test.ts) fail if another service gains the socket
or a private service publishes a port.
The read-only mount alone cannot limit Docker API operations. The workspace
and browser use Docker’s `none` networking mode, which removes the need for
upstream’s privileged firewall service. Internal networks isolate the server,
storage and inference. They give this computer no address on them, so other
accounts on it cannot open those services by container address. An account in
the `docker` group still controls everything. Only ingress publishes a port, on loopback, also with a
[public address](#give-nod-a-public-address). Its
[health check](src/ingress.mts) expects the [anonymous session challenge](contracts/pacts/ingress-to-nod.pact.json).
Readiness confirms that Nod requires sign-in. Check a real reply and
reload the conversation separately as described in step 5.

[llama.cpp](https://github.com/ggml-org/llama.cpp) serves the
[Qwen3.5-2B Q4_K_M model](https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/tree/f6d5376be1edb4d416d56da11e5397a961aca8ae).
The [model adapter](src/model-api.mts) exposes the configured context size
to Nod and forwards streaming replies. It copies the llama.cpp catalog into
null-prototype records, so its fields stay data. The [privacy notice](owner.md)
explains what stays on the host. See Nod’s
[license](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/LICENSE)
and [notices](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/NOTICE)
for upstream terms.

## What schedules can do here

Nod can save a one-time or recurring schedule when you ask in chat. The server
holds the schedule and starts the run itself, so Nod documents that a
self-hosted server keeps working with every client closed. Results wait in
Nod until you return.

**This edition does not monitor websites, and HoBo makes no claim that it
does.** No HoBo run has yet shown a schedule finishing while its owner was
away.

| Limit | What it means here |
| --- | --- |
| No outbound access | The server, browser, workspace and model have no route to the internet. A scheduled run cannot open a web page. |
| Public addresses only | Nod’s browser and web tools refuse loopback, private and container addresses. A test page on this host does not get around the first limit. |
| Open tab for notifications | The web app shows a browser notification only while a Nod tab is open. Telegram and WhatsApp delivery needs outbound access. |
| Running host | `hobo down` or a sleeping host stops schedules. A run that came due meanwhile starts once, late, when Nod is running again. Later runs of a recurring schedule that also came due are skipped. |
| Small local model | HoBo has not tested whether Qwen3.5-2B saves and follows a schedule reliably. Open **Scheduled** in Nod to confirm the saved time and instruction. |

Within those limits you can try reminders and work on local files. To stop
a schedule, use its switch in **Scheduled**, or select **Delete schedule** to remove it.

These limits come from this Bindle’s [services](local.compose.json) and from
Nod’s [schedule guide](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/docs/src/content/docs/use/schedules.md#keep-nod-running),
[security model](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/docs/src/content/docs/trust/security-model.md)
and [notification guide](https://github.com/n8n-io/nod/blob/3ff582d06657b438ef8c2ad2f496290e8f0e4fc5/docs/src/content/docs/use/chat.md#notifications)
at the pinned revision, read on December 23, 2026. The
[offline check trial](study/offline-check.md) describes the evidence needed
before anyone claims more, and `scripts/test/nod-claims.test.ts` fails on common
wordings of the claim.

## Check local readiness

From the repository root, run `node examples/nod/src/status.mts`. It checks
the same loopback sign-in challenge used by the ingress readiness probe and
prints the observation time and next action. A direct sign-in challenge
shows the server is ready for sign-in. It does not establish a signed-in
owner session or verify the model. An unexpected response is degraded.
An unreachable listener is unknown because the probe cannot tell whether
the installation is paused, starting or unavailable. With a
[public address](#give-nod-a-public-address) the status is ready only if that
address also passes its check. Set `HOBO_HOME` if you do not use `~/.hobo`.

### Show Nod on the operations page

Run `hobo serve control` from `examples/nod` in your own terminal to see what
is running, what failed and what to do next. Use the same HoBo home as
`hobo up`, and open the sign-in link it prints. See the
[CLI guide](../../apps/cli/README.md#show-a-local-deployment-to-its-owner) for
pause, resume and retry.

The page reads `localObserver` from `src/application.mts`, the module this
package exports as `./application`. It checks the sign-in challenge, the health
of the eight containers and, when the host passes `dataPath`, the disk that
holds the data. It never opens a conversation and never starts, stops or
restarts a service.

An empty container list means Nod is stopped, as after `hobo down`, unless its
address still answers. The revision comes from the running server image. If
`dataPath` is unreadable, the page shows the disk as unknown. The model stays
unknown until you confirm on the page that Nod replied. A missing container
list, disk, cost, update or backup result also stays unknown. The page does not
read the [backup record](#back-up-nod).

## Prove a real conversation in the browser

The acceptance harness opens the installed Nod in Chromium and grades one
conversation. It invents three errands with a random label and deadlines,
asks Nod to sort them, then changes one deadline without repeating the list.
Each reply must be the final message of its own completed turn and list only
the three errands, in order, with the exact label and times. The harness then
reloads and reopens the conversation and checks that another owner is refused.

Use a new installation with synthetic data on a disposable host, and get
approval before using a paid host or model. You need a desktop, a checkout
installed as in [Start the assistant](#start-the-assistant), and Playwright's
browser from `pnpm exec playwright install chromium`. Run the harness on a
second computer through the [SSH tunnel](#open-nod-from-another-computer).
Open the tunnel first. Note the UTC time when you start `hobo up`, and start
the harness right after it so that it sees the server become ready:

```sh
node examples/nod/src/acceptance.mts run --deployStarted 2026-12-23T09:00:00Z
```

Sign in through Nod's own form when the first window opens. The harness never
asks for or stores the access value. It skips the optional setup screens. If
no model is connected, connect one in the same window. When the second window
opens, the owner of a different installation tries their own access value.

The JSON report uses the step names of the
[first session acceptance script](study/first-session.md), `landing` to
`teardown`. It covers `server` to `reopen` and leaves the operator's steps as
`not run`. It records the server-ready, sign-in, model connection and reply
times in milliseconds, counts sign-in entries and setup clicks, and leaves out
the conversation, address and credentials. An offline server, a timeout, a
missing credential, a failed model or a wrong reply ends the run with a reason
and a nonzero exit code. `serverStartObserved` is false when the harness did
not see the server starting: it was already ready, or a loopback address
refused the connection, as it does before the tunnel opens. The ready time is
then only an upper bound and the run cannot qualify.

One passing run is not acceptance. Collect three runs from three clean
installations in one file, each with what the operator confirmed:

```json
[
  {
    "report": {},
    "operator": {
      "deploymentReceipt": "receipt identifier from hobo up",
      "permittedRealModel": true,
      "separateMachine": true,
      "secondOwnerHasOwnInstallation": true,
      "terminalCommandsByOwner": 0,
      "cleanupVerified": true
    }
  }
]
```

Run `node examples/nod/src/acceptance.mts qualify runs.json`. It accepts only
three passing browser runs with every confirmation. Keep failed runs with your
evidence. The simulated runs in `test/acceptance.test.ts` exercise the harness
and grader without Nod or a model, and never qualify. No accepted set of three
runs has been recorded yet.

## Move Nod to another server

You can move a Nod server that was installed on Linux from the
[upstream self-hosted bundle](https://nod.n8n.io/docs/deploy/self-host/) with
its own Postgres. An assistant started with `hobo up` cannot move this way,
because the upstream backup needs keys that stay in your owner store.
[Export it](#export-nod-to-a-computer-without-hobo) instead. HoBo
checks the facts you collect and reports what happened. It does not copy
data, change DNS or connect to either host. You run the move yourself with
the [upstream backup and restore steps](https://nod.n8n.io/docs/deploy/server-operations/).

Run the `pnpm` commands below from `examples/nod` in a checkout that is
[installed and built](#start-the-assistant). Run the `docker` and `sh`
commands in the folder of the Nod installation they name.

### Check the move first

Write what you know about the move to `facts.json`:

```json
{
  "source": {
    "id": "old-host",
    "microsPerHour": 7000,
    "owner": "verified",
    "installation": "self-hosted",
    "database": "bundled",
    "revision": "3ff582d06657b438ef8c2ad2f496290e8f0e4fc5",
    "volumeBytes": {
      "postgres-data": 400000000,
      "server-data": 300000000,
      "workspace-data": 200000000,
      "workspace-tools": 100000000,
      "browser-data": 50000000
    }
  },
  "destination": {
    "id": "new-host",
    "microsPerHour": 9000,
    "freshInstallation": true,
    "requirementsChecked": true,
    "bundleRevision": "3ff582d06657b438ef8c2ad2f496290e8f0e4fc5",
    "availableBytes": 50000000000
  },
  "backup": {
    "revision": "3ff582d06657b438ef8c2ad2f496290e8f0e4fc5",
    "digest": "sha256:<hex>",
    "fileBytes": {
      "postgres.dump": 200000000,
      "server-data.tar.gz": 150000000,
      "workspace-data.tar.gz": 120000000,
      "workspace-tools.tar.gz": 80000000,
      "browser-data.tar.gz": 50000000
    },
    "restoreVerified": true
  },
  "route": {
    "digest": "sha256:<hex>",
    "domainVerified": true,
    "dnsTtlMs": 60000
  },
  "limits": {
    "approvedDowntimeMs": 1800000,
    "maintenanceWindowMs": 3600000,
    "overlapMs": 86400000,
    "budgetMicros": 1000000,
    "egressMicrosPerGB": 0
  }
}
```

- Prices are in millionths of a dollar. `egressMicrosPerGB` is what the old
  host charges to send data out.
- `overlapMs` is how long you pay for both hosts. The cost counts both.
- `backup.digest` is the checksum of your encrypted backup archive.
  `route.digest` is the checksum of your saved DNS records.
- `backup.fileBytes` holds the size of each file in that backup. These are the
  bytes you send, so they set the transfer cost.
- Measure `availableBytes` after you prepare the images on the new host. The
  encrypted archive, the unpacked backup and the restored volumes all have to
  fit.
- Keep `dnsTtlMs` below the approved downtime. Until it expires, some visitors
  still reach the stopped server.
- Set `owner` to `verified` only after the owner signs in to the source and
  agrees to the move.
- Use `null` for a price, volume size, free space, revision, backup, route or
  approved downtime you do not have yet. Use `unknown` for an installation or
  database you have not checked.
- Use made-up host names. Leave addresses, tokens and database addresses out.
  Extra fields are refused.

Run `pnpm run move:assess facts.json`. It reads that one file and prints
whether the move is ready, with an instruction for each blocker. It exits with
an error code until nothing blocks the move. It refuses these sources:

| Source | What to do |
| --- | --- |
| The owner has not confirmed the move | Ask the owner to sign in and confirm. Copy nothing before that. |
| An assistant started with `hobo up` | Keep it running where it is. |
| Data only in the desktop app | Install a server separately. Connecting the app to a server does not move its data. |
| An external database | Plan the move by hand with your database provider's backup. |
| Another Nod revision | Upgrade a separate copy first, as described [below](#upgrade-nod-in-stages). |

Have the owner approve the printed plan `digest`. Any change to the facts
gives a new digest that needs a new approval. The one exception is the final
backup below. It replaces the test backup, so its checksum always differs. If
its files are larger, run the check again before you copy it. Stop the move if
the cost or disk space no longer fits.

### Prepare the new host

Do the slow work before you stop anything. The new host needs Docker Engine 25
or newer and the same processor type as the bundle. Unpack the same Nod bundle
into an empty folder there and run these commands in it. Stop if the first
line prints anything but `OK`.

```sh
sha256sum --check --quiet checksums.sha256 && echo OK
cat architecture && docker info --format '{{.Architecture}}'
```

`amd64` goes with `x86_64`, and `arm64` with `aarch64`. If they match, load the
images:

```sh
docker image load --input images.tar.gz
for image in $(grep -oE '[a-z]+:[^ ]+@sha256:[0-9a-f]{64}' compose.yaml | sort -u); do
  docker pull "$image"
done
```

- Do not run `setup.sh` or `install.sh` in this folder. Both create an `.env`
  file, and the restore refuses a folder that has one.
- Every restore uses up its folder and project name, including the test restore
  and one that fails. Stop the test copy when you have checked it, and unpack
  the bundle into another empty folder for the real move. You do not need to
  load the images again.
- Check that the new host can reach your model. An address such as
  `localhost`, or one on the old host's private network, stops working after
  the move.
- Choose how you encrypt the backup, and make sure you can decrypt it on the
  new host. It holds the access token and the Vault key.

To fill in `volumeBytes`, run this in the old server's folder:

```sh
project=$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' .env)
node=$(grep -oE 'node:[^ ]+@sha256:[0-9a-f]{64}' compose.yaml | head -1)
for volume in postgres-data server-data workspace-data workspace-tools browser-data; do
  echo "$volume"
  docker run --rm --network none \
    --mount "type=volume,src=${project}_$volume,dst=/data,readonly" \
    "$node" du -sb /data
done
```

### Measure the move

Wait until Nod has finished its current reply. A reply that is cut off ends as
interrupted, and the owner has to ask again.

In the Nod folder on the old server, make the final backup in this order:

1. Run `docker compose stop server browser workspace`. Postgres has to keep
   running for the backup.
2. Take both checksums described [below](#compare-the-two-copies).
3. Run `sh backup.sh /absolute/new-backup-folder`. The folder must not exist
   yet. The script restarts only what was running before, so Nod stays stopped.
4. Run `docker compose --profile https stop` and keep the old server stopped.
   Two running copies would run the same schedules twice.
5. Pack and encrypt the backup folder, and note the checksum of the archive.

Do not delete anything on the old host. You need it to recover.

In the unused Nod folder on the new host:

1. Copy the encrypted archive over, check its checksum and unpack it.
2. Run `sh restore.sh /absolute/backup-folder new-project-name`. It leaves Nod
   stopped.
3. Check `NOD_BIND_ADDRESS`, `PORT` and `NOD_PUBLIC_URL` in the restored `.env`.
   They still hold the old host's values.
4. Run `docker compose up -d --wait postgres` and take both checksums again.
   Continue only if they match.
5. Point the address at the new host. The old server is stopped, so nobody can
   write to it.
6. Run `docker compose up -d --wait`. If you use the HTTPS profile, wait until
   the address resolves to the new host and run
   `docker compose --profile https up -d --wait` instead, because the new
   certificate needs that. The images are loaded, so you do not need
   `install.sh`, which loads them again while Nod is down.
7. Open the address and check that Nod answers.

If a checksum differs or Nod does not start, stop the new copy and
[review the move](#review-an-interrupted-move) before you start either one.

#### Compare the two copies

Run these commands in the Nod folder while Nod is stopped and Postgres runs:

```sh
docker compose exec -T postgres pg_dump -U nod -d nod --data-only </dev/null |
  grep -vE '^\\(un)?restrict ' | LC_ALL=C sort | sha256sum

project=$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' .env)
node=$(grep -oE 'node:[^ ]+@sha256:[0-9a-f]{64}' compose.yaml | head -1)
docker run --rm --network none \
  --mount "type=volume,src=${project}_workspace-data,dst=/data,readonly" \
  "$node" sh -c 'cd /data && find . -type f -print0 | sort -z | xargs -0r sha256sum' |
  sha256sum
```

The first checksum covers the whole database: chats, settings, schedules and
encrypted passwords. Warnings about circular foreign keys are expected. Any
other error makes the checksum worthless, even if both match. The second covers
the workspace files and is the value for `workspace` in the record below.

#### Record what happened

From a third machine, check Nod's address before, during and after the move.
Write one line per check to `probes.csv` with the elapsed milliseconds and
`reachable` or `unreachable`, for example `1000,reachable`. Record the rest in
`record.json`:

```json
{
  "approvedDowntimeMs": 1800000,
  "transferredBytes": 600000000,
  "writes": {
    "acknowledged": ["sha256:<hex>", "sha256:<hex>"],
    "readBack": ["sha256:<hex>", "sha256:<hex>"]
  },
  "workspace": { "source": "sha256:<hex>", "destination": "sha256:<hex>" },
  "vaultReadable": true,
  "activeSchedulers": 1,
  "actions": { "due": ["reminder-1"], "ran": ["reminder-1"] },
  "overlap": {
    "elapsedMs": 86400000,
    "sourceMicrosPerHour": 7000,
    "destinationMicrosPerHour": 9000
  }
}
```

- `writes.acknowledged` holds the checksum of each test record Nod confirmed,
  oldest first. Give each record different text. `writes.readBack` holds the
  checksums of the records you found on the new server.
- `workspace` holds one checksum of all workspace files on each host.
- `actions.due` lists the scheduled actions that should have run during the
  move, and `actions.ran` lists what did run. List an action once for each
  time, so an hourly action due twice appears twice.
- Use `null` for any top-level value, or either hourly price, that you did not
  measure. Keep names and conversations out of both files.

Run `pnpm run move:report probes.csv record.json`. The report gives the time
Nod was unreachable, the bytes transferred, the last committed change, missed
actions and the cost of running both hosts.

| Verdict | Meaning |
| --- | --- |
| `passed` | Everything was measured and nothing failed. Missed actions are listed but do not fail the move. |
| `failed` | A confirmed write is missing, the downtime may exceed the approved limit, workspace files differ, the Vault cannot be read, an action ran more often than it was due, or the number of running schedulers is not one. |
| `incomplete` | Nothing failed, but the values under `unmeasured` are `unknown`. |

Downtime has a lower and an upper bound, because Nod can stop or return
between two checks. Check more often to bring them closer. Several outages are
added together. If no check failed, the downtime is `unknown`, because a
short outage could fall between two checks.

### What a real move showed

On December 23, 2026 the pinned Nod was moved between two Docker
daemons on one machine. Each had its own images, volumes, network address and
home folder. This was not a move between two physical hosts. The
data was synthetic, but Nod, its replies from the local Qwen3.5-2B model and
the reminders were real.

| Move | Result | Unreachable |
| --- | --- | --- |
| New host's Docker killed during the restore | Went back to the old server with every chat, setting and password unchanged | About 134 seconds, including the review |
| Old to new, started with `install.sh` | Passed | About 129 seconds, 91 of them in `install.sh` |
| New host back to the old one, started with `docker compose up` | Passed | About 40 seconds |
| Old to new again, with the steps above as written | Passed. Both checksums matched before Nod started | About 38 seconds |

- The browser stayed signed in, because the address and access token did not
  change. The saved password could still be read.
- While the source was stopped, a message sent to the address was refused. The
  source stayed stopped when its Docker restarted, and its database checksum
  was the same after the move.
- A message sent just before the stop was kept. Its unfinished reply was
  marked interrupted.
- A reminder that fell due during the move ran once, on the new host.

The backup was about 0.2 MB. A larger one takes longer to copy and restore. The
address was served by the owner's own TLS proxy, so the HTTPS profile was not
tried. A move between two physical hosts, with a real DNS change, has not been
recorded yet.

### Review an interrupted move

Keep the source and destination stopped for writes while you verify the
last committed state. Run `node examples/nod/src/move-return.mts` to review
the next recovery path. Supply `--fenced` only when writers and schedulers
are stopped, and `--destinationWrites none` or `--destinationWrites observed`
only when confirmed. Give the last verified commit digest as
`--lastCommitted` and the matching digest from each verified copy as
`--sourceSnapshot` or `--destinationSnapshot` using `sha256:<hex>` values.

Before any destination write, a matching source can be considered for
return. After a destination write, recover from the copy verified against
the latest committed record. Missing evidence holds the decision. Review
the output with the owner before opening one writer and scheduler. The
command neither changes DNS nor touches either installation.

| What you know | What the command prints | What to do |
| --- | --- | --- |
| A writer or scheduler may still be running | `writers-not-fenced` | Stop Nod on both hosts, then review again. |
| You cannot name the last confirmed record | `last-commit-unverified` | Stop. Find the last record Nod confirmed before you open either copy. |
| The new server failed its TLS or readiness check, took no write, and the old copy matches the last record | `review-source-return` | Restore the old route and start only the old server. |
| The new server took a write and its copy matches the last record | `review-destination-recovery` | Keep the old server stopped. Repair the new server, or back it up and restore that backup on a fresh installation. |
| The new server took a write and its copy does not match, or you cannot tell whether it took one | `writer-or-snapshot-state-unverified` | Stop. See below. |
| You cannot reach one of the hosts | Do not run it | Change nothing. Get access back, then review again from the start. |

**Stop when the state is unknown.** If no copy matches the last confirmed
record, keep both servers stopped and both copies and every backup in place.
Do not change DNS, restore over a copy or start Nod to have a look, because
starting it can run schedules and write. The owner has to compare the copies
and decide which records to keep. If a recovery is interrupted, keep Nod
stopped and review again. The decision depends only on the evidence, so the
same evidence gives the same answer.

Recovery cannot undo what Nod already did elsewhere, such as a message it
sent. Give the owner the list of actions that ran.

**Costs continue until you stop them.** An aborted move leaves you paying for
both hosts, at the sum of their hourly prices, plus stored backups and any
charge for sending data again. Nothing here removes a host for you. Stopping
Nod does not stop the host charge. Delete a host only after the recovered
copy is verified and backed up and the owner agrees.

### Rehearse a failed move

Run `pnpm run move:rehearse` to see these decisions carried out on made-up
data in a temporary folder. It needs no server, contacts nothing and removes
the folder at the end.

| Case | What happens |
| --- | --- |
| `failed-readiness` | The new copy fails its check before the switch. The old copy opens again with every record. |
| `failed-after-write` | The new copy takes a write and then fails. A fresh copy is made from it. The old copy is started by mistake, and the rehearsal's own write lock refuses its writes. A real Nod has no such lock. |
| `interrupted-recovery` | Recovery stops while the fresh copy is compared, then again at the last check before the switch, and finishes on the third try. |
| `operator-access-lost` | Recovery holds and changes no file until access returns. |
| `unknown-state` | The new copy has lost its last record. Every copy stays closed. |

For each case, the JSON output lists the checksum and last record of every
copy before and after, the decision, the record verified before a copy
reopened, the outage, the cost of running both hosts, what they still cost
per hour and a trace of the steps. It holds no record text, file paths or addresses, so you can share it.
The command exits with an error code if a case ends differently.

The clock and prices are simulated, so the outage and cost show how they are
counted and do not predict your move. The rehearsal has no Vault, TLS or DNS,
and an interruption is a failed step, not a half-written copy or a killed
process.

**A real Nod behaves differently in three ways.** These were seen with the
pinned Nod version, moving made-up data between separate installations on one
machine:

- Nod does not know it has been replaced. An old copy that is started again
  accepts writes and can run its schedules. Only keeping it stopped prevents
  that.
- `backup.sh` starts again whatever was running before it. Stop the `server`
  service first, or the old copy reopens when the backup ends.
- An interrupted `backup.sh` leaves no `complete` file, and `restore.sh`
  refuses that backup. After an interrupted `restore.sh`, use a fresh checkout
  and a new project name. Keep the unfinished one until the recovery is
  verified.

A return between two real hosts has not been recorded yet.

## Upgrade Nod in stages

This folder pins one Nod version in [`src/pinned-revision.ts`](src/pinned-revision.ts).
[`src/release.ts`](src/release.ts) also lists the next one:

| Nod | Revision | Used for |
| --- | --- | --- |
| 14 December 2026 | `3ff582d06657b438ef8c2ad2f496290e8f0e4fc5` | New installations |
| 0.11.4 | `06ac45b156f514ab4f60ff5d8f19924de22c90ce` | The upgrade |

Nod changes its database when a new version starts, and the earlier version
must not start on the changed database. So you try the upgrade on a canary
first, a separate Nod that holds only made-up data. Your own Nod comes after
that, and only with your approval.

Use one HoBo home for the canary and your own Nod. Both use port 4312, so only
one can run at a time. Run `hobo down` in your own folder while you test. An
approval counts only canaries from the same HoBo home.

1. Create the canary, then prepare and start it as in
   [Start the assistant](#start-the-assistant). Chat with it, save a login in
   Nod’s Vault and let it write a file, so there is something to check.

   ```sh
   pnpm --silent upgrade canary --home "$HOBO_HOME" --folder /absolute/path/nod-canary
   ```

2. Build the new images while Nod runs. The result is valid for seven days.
   Change that with `--valid-days`, up to 30. On a computer without internet
   access, load the images and copy the `upgrades/nod/assets` folder from the
   HoBo home of a computer that ran this command, then add `--offline`.

   ```sh
   pnpm --silent upgrade prepare --home "$HOBO_HOME"
   ```

3. Make a backup in the canary’s folder with
   [`pnpm --silent backup run`](#back-up-nod), then upgrade the canary.

   ```sh
   pnpm --silent upgrade run --home "$HOBO_HOME" \
     --folder /absolute/path/nod-canary \
     --recovery-folder /absolute/path/nod-canary-recovered
   ```

   HoBo first creates the recovery folder, prepares it and opens its owner
   store. The store is chosen per folder, so the first run usually stops
   there, with Nod still running. Connect the store for the recovery folder as
   in [Start the assistant](#start-the-assistant), then run the command again.
   Stay at the terminal, because your store may ask you to sign in more than once.
4. Repeat with a second canary and `--inject-failure`. HoBo then fails the
   upgrade on purpose after the database has changed, and you see the recovery.
   Only a canary accepts this option.
5. Read `pnpm --silent upgrade report --home "$HOBO_HOME"`. The upgrade
   commands refuse if another account owns this Nod or one that they upgraded.
   To go on, make a
   backup of your own Nod and run the upgrade for its folder. HoBo refuses and
   prints an approval code for exactly that folder, version and set of images.
   Run it again with `--approve` and that code. A new preparation needs a new
   approval.

Before it stops anything, `upgrade run` measures these facts itself and
refuses if one does not hold:

| Reason | What it means |
| --- | --- |
| `no-newer-revision` | The folder already holds the newest version. |
| `candidate-not-prepared` | An image is missing, or is not the one that was prepared. |
| `incompatible-architecture` | The images do not match Docker’s own platform. |
| `preparation-expired` | The preparation is past its limit. |
| `verified-backup-required` | The newest backup does not open completely, is from another version or project, or a later one was cut off. |
| `installation-unhealthy` | A service is not ready, or Nod refuses its access token. |
| `recovery-folder-in-use` | The recovery folder holds something other than an unused copy of the current version. |
| `another-nod-running` | Another Nod server runs on this computer. |
| `insufficient-or-unknown-disk` | There is no room for another backup and a restored copy next to the upgraded one. |
| `passed-canary-required` | No canary has passed with these exact images. |
| `owner-approval-required` | The approval is missing or is for another plan. |

It then waits until Nod is idle, stops everything that can write, takes one more encrypted
backup and starts the new version in the same folder. The project name,
volumes and credentials stay the same. The upgrade counts only if the message
history, the contents of every workspace file, the saved logins and the channels
are unchanged, the same access token still signs in, and exactly one Nod
server runs. The check reads Nod’s database and files. It does not ask the
model for a reply.

| When it fails | What HoBo does |
| --- | --- |
| Before the new version starts | It starts the earlier version again in the same folder. The data was not changed. |
| After the new version started | It stops the upgraded Nod, restores the last backup into the recovery folder and starts the earlier version there. Use that folder from then on. |
| The command is cut off | Run the same command again. It finishes one of the two steps above. |

A recovery renews the access token, so sign in again with the new sign-in
entry. Anything written after the last backup stays only in the upgraded
volumes, which HoBo keeps and never starts again. Neither the earlier version
nor the replaced copy can start there: preparation refuses the earlier version, and
`hobo up` refuses a Nod that was restored elsewhere. Remove those volumes yourself once you
no longer need them.

A `backup schedule` that was running keeps the old version and stops making
backups. Start it again after the upgrade. You can then delete a recovery
folder that was not needed.

On December 26, 2026, both paths ran on one computer with Docker, both sets of
images and the model already prepared. The data was made up: two messages, one
Vault login, one schedule and three files or fewer. No channel was connected, so moving a
connected channel is not tested yet.

| Observed | Upgrade | Failure on purpose after the database change, then recovery |
| --- | --- | --- |
| Nod unavailable, at most | 64.6 s | 144.8 s |
| Nod servers running afterwards | 1 | 1 |
| Access token | Unchanged | Renewed |

More data takes longer.

An upgrade changes `src/pinned-revision.ts` and `local.compose.json` in the
folder. Keep those changes when you update your checkout.

## Measure a first session

Follow the [first session acceptance script](study/first-session.md) for the
ordered steps, their pass conditions and the manual baseline sheet. A session
passes only on a new reply. A green health check alone fails.

Use the [first-use reducer](src/first-use.ts) with synthetic traces or with
explicitly opted-in owners during an approved study. The reducer runs offline
and stores or sends nothing. An observer can record milestones directly or get
owner confirmation when Nod has no signal. Do not record the conversation.

| Event | When to record it |
| --- | --- |
| `model-declared` | The owner says which model they can use, before the hosting review. |
| `review-confirmed` | Hosting review is confirmed. Start the attempt timer at zero. |
| `server-ready` | The Nod server completes its readiness check. |
| `owner-accessed` | The owner reaches the signed-in Nod interface. |
| `model-connected` | The owner confirms a working model connection. |
| `first-reply` | The owner confirms Nod returned a real reply. |
| `cancelled` | The owner stops a reviewed attempt. |
| `failed` | The reviewed attempt fails before the reply. |

Each event contains only its name and elapsed milliseconds. `model-declared`
also has the choice: `plan`, `api`, `local` or `none`. Its time starts when the
model step opens, and it never counts as a reviewed attempt. Only the last
choice in an attempt counts.

The reducer checks every event in every attempt, including those after an
attempt ends or a reply succeeds. It refuses the whole trace if it finds any
other field, and names the field without repeating its value. It withholds a
field name that is not one short plain word, because the name could hold
content. Only a repeat of the same final event may follow the end of an attempt.

Deployment time
ends at server readiness. Report the wait between readiness and owner access
separately. Treat an unfinished trace as abandoned when the observation
window closes. Keep retries together for one observation session so only the
first successful reply counts. Keep counts of terminal commands and
configuration-file edits separately. Both need to be zero to meet both
requirements.

Start with five consenting first-time owners in a formative round. This round
follows real installations and is separate from the
[offer comprehension study](study/README.md). After
addressing its findings, run a separate pilot with ten consenting first-time
owners. Report how many reached a reply out of consenting owners who confirmed
the review, including those who abandoned or failed. Also report attempts and
retries separately. Exclude sessions that opt out or withdraw, and discard
their local traces. For an approved study, retain raw timing traces only
through validation, for at most 30 days, and keep only cohort-level counts
and timings thereafter. Record synthetic test results separately from observed
pilot results.


### Ten-owner pilot report

Use `summarizePilot` in `src/pilot.ts` for a consented cohort independent of
the comprehension study. Assign one slot (1–10) per owner. Keep the screening
counts by exclusion reason separately. Record elapsed milliseconds from the
original approval through retries. Use null for unreached stages. Record the
time from first visit to approval separately. For a reply that required help,
use `coached` even if the result was useful. Keep names, prompts, responses
and credentials out of observations. The report refuses an observation with any
other field, and names the field without repeating its value.

The ten-minute target uses the pilot clock. It starts at the original approval
and keeps running through retries. The first-use reducer times only the
successful attempt, so do not use its total for this target.

If an owner withdraws, discard their data and give the slot to a new consenting
owner. Pass the cohort's `withdrawals` count and `criticalIncident` flag as the
second argument. The report states the number of withdrawals and nothing else
about them. Set the flag if any critical incident is unresolved, so the pilot
still halts after the affected owner withdraws.

Stop immediately on cross-owner exposure, unauthorized spending or unresolved
data loss. Mark the critical incident and record remediation before resuming.
The report flags a halt even for a partial cohort. Compare each stage only
with the same manual baseline, reporting its sample count, median and
nearest-rank p90. Count independent replies within ten minutes against all
ten slots. Review reopen, estimate comprehension and cleanup individually.
The synthetic regression cases in `test/pilot.test.ts` exercise the report.

### Preview a support report

Run `node examples/nod/src/support-report.mts` to preview a report from
the local readiness probe. It prints its own correlation ID, the expected
app revision, the observation time, and the status and reason. Review it
in the terminal. The command sends nothing, saves nothing and does not
restart the installation. If you choose to share it, copy the report
alone. Avoid adding terminal output from other commands.

### Can an agent host this edition for free?

For a zero-dollar deployment, keep managed hosting unavailable until the
provider supports the complete stack, private access for the intended owner,
and a verified way to stop before any charge. A temporary URL alone does
not establish that the owner can use or retain this installation.

| Candidate | What the agent can start | Why this edition cannot use it yet |
| --- | --- | --- |
| [Railway trial VM](https://railway.com/free-vm) | Anonymous SSH, 60 minutes of build time and a 24-hour claim window | The 2 vCPU, 2 GB machine falls below the local model recommendation. Before claim, the preview is restricted to the creating IP, which may belong to a remote agent. Free operation after transfer is unverified. |
| [Cloudflare temporary account](https://developers.cloudflare.com/workers/platform/claim-deployments/) | An agent can publish a Worker and give the owner a private claim link | Worker deployment does not supply the dedicated Linux host, container network and persistent volumes used here. |
| [DigitalOcean and Hetzner](../../docs/reference/live-provider-matrix.md) | HoBo tests the resource resolvers with simulated transports | Neither has a verified anonymous VM allocation and claim path with a zero-dollar guarantee. |

On a homelab server with capacity already available, the local CPU model
avoids a hosted inference subscription. Electricity and hardware remain the
owner's responsibility. Keep the installation on loopback. Never forward a
claim link in public output or automatically convert a trial to paid hosting.
