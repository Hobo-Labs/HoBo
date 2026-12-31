# @hobo/cli

For repository CI, run `hobo ci connect`; see [CI setup and command reference](CI.md)
for Git remote detection, isolated runner consent, account credentials, run logs,
retries, staged relay production delivery from the owner's store session, and
the documented Vercel CLI parity.

**Product composition root** for the end-user `hobo` CLI (and `hobo-mcp`).
This package is the composed product binary; **`@hobo/commands`** is the shell,
parser, registry, and command factories. Un-injected factories fall back to
intentional stubs; this package supplies the default runtimes so lifecycle verbs
run end to end in-process.

`hobo cd` opens the CD runtime directly, except for `up`, `down` and `plan`,
which converge the CD project through the default Yard. It retains owner-key
checks and process egress policy while leaving the default Yard, its provider
registry and its local event store unopened. Deployment and CI commands that
do not need the Yard use the command shell directly, so parsing their options
does not load the scaffolding or code generation factories.

The binary loads the owner keys required for the selected verb. Claim storage
and the Pulumi runtime read those keys from the same process-local vault in
`src/owner-key-vault.ts`. Neither consumer imports the command selector or
opens the owner's secret store to read a key.

```ts
import { createComposedHoboCli } from "@hobo/cli";

const cli = createComposedHoboCli();
await cli.run(["up", "--json"], { cwd: projectDir });
```

- `createComposedHoboCli(options?)` — the composed CLI (one shared YardRuntime
  across plan/up/down; login uses the broker-aware handler; new/build/codegen
  use the `@hobo/commands` handlers).
- `createDefaultYardRuntime(options?)` — the default cloud runtime.
- `createDefaultDevRuntime(options?)` — the default offline dev runtime.
- `createDefaultCollectionTarget(projectDir?)` — the default collect target.

## Serve a prebuilt website on a local Yard

If your checkout already has a folder of public files with `index.html`,
point HoBo at that folder. For example, from the checkout root run

```sh
hobo up --cwd ./dist
```

Open the printed loopback URL. HoBo wraps the files in a web Bindle in memory,
places it through the embedded broker and checks that HTTP GET returns 200
and the exact bytes of the approved index. Browser scripts stay in the browser.
HoBo runs no build, installs no application dependencies and publishes nothing
to a remote broker. Use a local component host. If hosting fails, run
`hobo doctor --cwd ./dist`.

| To | Run |
|---|---|
| Review files offline | `hobo inspect source --cwd ./dist --json` |
| Check the digest before starting a worker | `hobo up --cwd ./dist --what-if --json` |
| Recheck the same lease or replace it after files change | `hobo up --cwd ./dist --json` |
| See whether the app is deployed and its address | `hobo status --cwd ./dist` |
| See the running local deployment, its URL and Camp | `hobo inspect --cwd ./dist --json` |
| Confirm drift has nothing to compare for a local lease | `hobo drift --cwd ./dist --json` |
| Stop the local deployment | `hobo down --cwd ./dist` |

Read `data.staticSite` for the entry file, file count and total bytes.
Preview and deployment report `data.contentFingerprint`. A running deployment
also returns `data.primaryUrl`, `data.probe.status`, `data.reused`, the lease
in `data.deploymentId` and the selected Yard, provider, Camp and broker.
The worker serves a snapshot. Stop it before deleting the folder. Keep its
private `.hobo` state out of any public upload.

Use a dedicated output folder with a nonempty `index.html`. It can contain
HTML, CSS, JS, MJS, WASM, SVG, ICO, PNG, JPEG, WebP, AVIF, GIF, WOFF, WOFF2,
TTF, OTF, web manifests (`.webmanifest`) and a root `robots.txt`. A trailing
slash requests that directory's `index.html`. The limits are 4,096 entries,
16 directory levels, 16 MiB per file and 64 MiB total. Keep repository
metadata, hidden files, links, source maps, source directories, manifests
such as `package.json` and server configuration outside the folder. Check
the contents of the assets yourself for secrets.

For an existing trusted Bindle, run `hobo up --what-if` and `hobo up` from
its project root. For an immutable app package, choose the destination with
`hobo cd camp list --yard ./yard.ts` using your trusted operator module.
Record its build with `hobo cd build record --file build.json --yard ./yard.ts` and
promote that exact version with `hobo cd promote <build> --camp <camp>
--yard ./yard.ts`. The [registered Yard guide](CD.md#delivering-through-registered-yards)
covers matching the package to an authorized Station, Junction and Yard.

## Command options

`hobo access`, `connection`, `identity`, `trails`, `replay`, `station`,
`broker` and `offer` read their options from `flags.subcommandOptions`, which
`@hobo/cli-shell` fills from each verb's subcommand table under the option's
dashed name, so `--installation-id` arrives as `installation-id`. `--home`
arrives in `flags.home`. `hobo offer --at` takes epoch milliseconds and refuses
anything else. `hobo serve --once`, `hobo serve cd --once` and `hobo serve console --once` bind, report the
address and return. Each verb's `--help` lists the options it reads.

## Accepting an offer

`hobo offer <recipe-id>` prints the terms, the offer digest and the exact
`accept` and `decline` commands. It contacts no provider and records no
decision. `--json` returns the same digest under `data.offerDigest` and the
same terms under `data.review`. Offers are signed with an Ed25519 key derived
from the owner's claim key. The owner's secret store supplies that key when one
is configured. Otherwise the first offer creates it under `HOBO_HOME/claims`.

A recipe is unavailable when HoBo has no driver for one of its products, or when
the evidence for that product is missing, unsigned or expired.
`hobo recipes list` and `hobo recipes show` name the products and the reason,
and `hobo offer` refuses with `HOBO_OFFER_RECIPE_UNAVAILABLE` and the same
reason. All three count drivers installed with `hobo add`.

`hobo offer accept` compiles the offer again. It refuses a changed digest or a
missing consent, then signs and records the decision. An offer covers the whole
Bindle, so HoBo refuses to compile one for a Bindle with resources it cannot
describe, such as a schedule. The names in `requiredConsents` cannot contain
a comma.

Decisions are kept for each project path in `HOBO_HOME/offers`.
`HOBO_HOME/claims/offer-owner.json` holds the owner's public key. A session with
an agent identity, the HoBo MCP server and `hobo runbook` steps get an unsigned
preview and cannot accept, decline or withdraw. They never load the owner's key.
Neither the preview nor a refusal from `hobo offer` or `hobo up` shows them the
project or home path. For the same terms and `--at`, the preview has the same
`data.termsDigest` as the owner's review, so the two can be compared.
`data.offerDigest` also covers the signature, so only the owner's review has it.

A declined offer stops an agent's `hobo up` if the decline is in the home given
by `--home`, the session's `HOBO_HOME` or the operating system account's default
`~/.hobo`. These checks guard against mistakes, not against a hostile program
running as the owner's own operating system user. Such a program can unset
`HOBO_AGENT_ID` and act as the owner, read or change files in the HoBo home, or
copy the project to a new path, where no decision applies. A decline in a custom
home is also missed if the agent points `HOBO_HOME` elsewhere. To stop those, run
the agent as another operating system user, or in a container without the HoBo
home.

`hobo up` checks the recorded decision before any provider or broker call.
Without the owner, it checks the session's own HoBo home first, so `--home`
cannot hide a decision recorded there. Start the MCP server with the
`HOBO_HOME` the owner uses for offers.

| Decision | What `hobo up` does |
|---|---|
| None, or withdrawn | Deploys without an offer |
| Accepted and unchanged | Deploys with the accepted digests |
| Accepted, but the terms or catalog changed | Stops with `HOBO_UP_OFFER_CHANGED` |
| Accepted, but a resource's planned provider or product cannot be matched, or `--camp` names another Camp | Stops with `HOBO_UP_OFFER_PLACEMENT_CHANGED` |
| Accepted and already used on another target | Stops with `HOBO_UP_OFFER_TARGET_CHANGED` |
| Accepted, with `--to` or `--rollback` | Stops with `HOBO_UP_OFFER_REVISION_UNSUPPORTED` |
| Accepted for a trial that nothing can delete at its end | Stops with `HOBO_UP_OFFER_TRIAL_NOT_REMOVABLE` |
| Expired | Stops with `HOBO_UP_OFFER_EXPIRED` |
| Declined | Stops with `HOBO_UP_OFFER_DECLINED` |

A remote broker must advertise `supportsOfferBinding` in its discovery
document. HoBo sends it the accepted digests and provider ids as `offer`, and
the accepted Camp as `camp` when the offer has only one. The
broker must treat `offerDigest` as the idempotency key, return the existing
deployment for a repeated digest, and echo `offerDigest` and `providerIds`.
Repeating `hobo up` therefore returns the same deployment.
`data.existingDeployment` is `yes` when the broker returned the recorded
deployment, `possible` after a request with no confirmed result, and otherwise
`no`. Accept a new offer to deploy later changes. The built-in local host does
not report recipe product ids, so HoBo refuses to run an accepted offer there.

An offer is a trial unless every part of it runs on the owner's own host. For a
trial, the broker must also list each provider under `trialCleanupProviders` in
its discovery document. By listing one, the broker says that it can check who
owns the trial's resources there and delete the unclaimed ones. HoBo relies on
that statement and does not test it. A provider that expires trials by itself
must be listed too. HoBo never starts such an offer without a broker, because it
records no trial that it could end. An offer already sent to a broker can still be
recovered there.

If the broker does not confirm the terms, or creates a second deployment for
the offer, HoBo stops with
`HOBO_UP_OFFER_NOT_HONOURED` and will not send that offer again.

If a response is lost, run `hobo up` again to recover the same deployment.
While that result is unknown, HoBo refuses to accept different terms.
`hobo offer withdraw` clears that hold, so check the broker for a deployment
first. `hobo offer status` shows the decision and its deployment.

When an offer has a trial lease, `hobo offer` also states the estimated monthly cost
after the trial, from the project's `hobo.costs.json`. Without that file, or when the
estimate is refused, it says the cost is unknown. An invalid file is refused with
`HOBO_OFFER_COSTS_INVALID`.

### Renting one dedicated server

A project can offer one new server in the owner's own provider account.
DigitalOcean is the only provider. The project exports its recipes from
`.hobo/recipes.mjs`, or from the `./hobo-recipes` export in `package.json`. The
same module exports `serverSetups`, the first-boot scripts whose digests the
recipes name.

The offer shows the size, region, image, access, end time and the most the
server may cost. That maximum is a limit, not the provider's price. `hobo up`
reads the current price and stops before it creates a server if that would
cost more by the end time. The owner store supplies `DIGITALOCEAN_TOKEN` through
the project's owner session.

`hobo up` records the current price for the whole term as a held amount, then
creates a private network, a firewall with no inbound rules and one server. If
the offer has the `publicWeb` term, the firewall also accepts TCP ports 80 and
443 from any address, and the offer says so. It adds no SSH key. HoBo cannot see
the first-boot script run, so check it in the provider's console. The record of
the server and the provider's resource IDs stays in `HOBO_HOME/servers`. Command
output never shows those IDs. `--home` does not move this record.

| Result | What it means |
|---|---|
| `HOBO_OFFER_RECIPE_UNAVAILABLE` | No qualified driver is installed for the server. This is the case today |
| `HOBO_SERVER_CREATE_REFUSED` | The provider refused, for example because of a quota. Run `hobo up` again after you fix the cause |
| `HOBO_SERVER_CREATE_UNCONFIRMED` | The provider never confirmed the request. The server may exist and be billed. The held amount stays held |
| `HOBO_SERVER_DUPLICATE` | The account has more than one server for this offer. `hobo down --delete` removes all of them |
| `HOBO_SERVER_TERMS_NOT_MET` | What the provider made differs from the offer |
| `HOBO_SERVER_OTHER_ACCOUNT` | The token belongs to a different account from the one that holds the server |
| `HOBO_SERVER_DELETE_REQUIRED` | `hobo down` alone keeps the server, because removing it deletes its data. Add `--delete` |
| `HOBO_SERVER_DELETE_UNCONFIRMED` | The owner did not confirm the deletion in their own terminal. Nothing was removed |
| `HOBO_SERVER_STANDING` | The project still has a server from an offer that no longer applies |

After an interruption, run `hobo up` again. It looks for the server by name and
owner mark. If the provider never answered the create request, HoBo sends no
second one for ten minutes, because the first server may still appear. In that
time `hobo down --delete` also keeps the record open. A server that appears
later than that is not found, so check the account if a request went unanswered.

#### Sign in on a server without a browser

`hobo up` prepares the server's sign-in from your own computer before it rents
anything. If it cannot, it says why and creates no server. You need:

- Infisical as the CD owner store. 1Password and Bitwarden are refused, because
  each needs one of your store credentials on the server.
- `HOBO_OIDC_ISSUER` set to an issuer with device sign-in that Infisical can reach
  over HTTPS.
- A current `hobo login` on your own computer.

`hobo up` then creates an Infisical project and a machine identity for this server,
and prints `export` lines without secrets. In the provider's console, paste them
into the server's shell and run `hobo login`. Approve its code from any device.
`hobo up` on the server uses that sign-in until it expires and does not ask again
before then. In a new shell, paste the lines again. `hobo status` on your own
computer shows them.

The server can read its own Infisical project and not your others. Your store
credentials never reach it. Its saved HoBo sign-in can open that project until it
expires. `hobo down --delete` does not remove the project or the identity, both
named `hobo-server-…`. Delete the identity in Infisical afterwards. Keep the project
while you keep a backup from that server, because the backup's key is only there.

The held amount is separate from a hosting budget. A project that requires a
hosting budget cannot rent a server yet, and `hobo up` refuses with
`HOBO_SERVER_BUDGET_UNSUPPORTED`.

**The provider does not delete the server at the end time.** Billing continues
until `hobo down --delete` deletes it. `hobo status` shows the server, its end
time and what the provider may still bill. `hobo down --delete` deletes the
server with its disk, the firewall and the network, and takes no `--recovery`
statement, so copy your data first. Before it deletes a server, it says how many
it found and asks you to type a phrase in your own terminal. Without `--delete`,
`hobo down` stops local services and keeps the server. It reports success only
after the provider no longer lists them. The amount stays held afterwards,
because HoBo does not read the final charges. If you move the project folder,
`hobo status` and `hobo down` name the old path. Put the project back there to
remove the server.
## Deployment operations

Use `hobo access operate '{"intent":"diagnose"}' --json` for a deployment
selected by the authenticated host. The MCP tool is `access` with the same
two arguments, `operate` and the JSON command. Both return the service
result in `data`. A missing host returns `unsupported`. A project directory,
camp or caller-supplied identity cannot select another deployment.
Pass operation arguments inside the JSON. The CLI refuses deployment flags
such as `--target`, `--check` or `--force` on this command.

Pass a verified `ResourceCommandHost` from `@hobo-labs/platform-sdk/operators`
to `createComposedHoboCli({ operations })`. To mount the console and API in
`hobo serve control`, use `createComposedHoboCli({controlMounts:{operations: mount}})`
with a per-request resolver as described by `@hobo/ui-control-api`. The server
owns its listener and home settings. Mounts cannot override them.

### Hosted console

`hobo serve console --config <file>` serves the console where signed-in people
manage their organizations, members, workspaces, projects and provider catalogs.
They can review provider capabilities and see the recorded status and topology
of their projects. It listens on `127.0.0.1:8792` unless you pass `--host` and
`--port`. Put a TLS proxy that keeps the `Host` header in front of it. It serves
none of the routes of `hobo serve control`.

```json
{
  "v": 1,
  "origin": "https://console.example.com",
  "signIn": [
    {
      "name": "work",
      "kind": "oidc",
      "issuer": "https://login.example.com",
      "clientId": "hobo-console",
      "clientSecret": "owner://HOBO_CONSOLE_CLIENT_SECRET"
    }
  ],
  "people": [{ "principal": "login.example.com/ada", "tenant": "acme" }],
  "claims": [
    {
      "issuer": "https://login.example.com",
      "claim": "groups",
      "equals": "globex",
      "tenant": "globex"
    }
  ],
  "operatorTenant": "yard-operators"
}
```

- `origin` is the public address. Register `<origin>/console/sign-in/callback`
  with the provider. Use `http://localhost:<port>` only on your own computer.
- `kind` is `oidc` or `atproto`. `name` appears on the sign-in button. Each
  provider needs its own host. Write an issuer without a slash at the end. GitHub
  is not accepted: a GitHub username can pass to another person, who would then
  get the first person's organizations.
- `clientSecret` names an entry in the owner's secret store. Leave it out for a
  public client. The command refuses a file that contains the secret itself.
- `people` places a named person in a tenant. `claims` places everyone whose
  sign-in carries that whole value: `globex` does not match the group
  `globex contractors`. Someone without either has no access. Restart the
  command after you change the file.
- `operatorTenant` turns on the admin pages at `/console/admin`. Everyone whom
  `people` or `claims` places in that tenant can see every tenant with recorded
  deployments or organizations, so give it to operators and nobody else. For
  everyone else, owners of an organization included, the pages do not exist.
  They are read-only and report no limits. Nothing in this command closes or
  erases a tenant, so each one is shown as open. Leave it out to serve no admin
  pages.
- A project can join a workspace only when HoBo recorded its deployment for the
  same tenant and the person who adds it holds that deployment, after signing in
  with `hobo login` at the same OIDC issuer.
- The Deployments pages show a deployment only while the person who holds it is a
  member of the organization that lists its project. After a hand-over to someone
  outside the organization, the pages say "Missing".
- Under "Capabilities", an owner or operator requests a provider by its manifest
  and an owner who did not request it approves or refuses that version. A
  provider that is already added is listed with a button that requests a review
  of the installed version. [Capability reviews](#capability-reviews) says where
  a decision applies.

Add `marketplace` to let people browse a registry's entries:

```json
"marketplace": {
  "registry": "https://registry.example.com",
  "trust": "marketplace-trust.json"
}
```

- `registry` is an address without a path. Plain HTTP works only for `localhost`
  and `127.0.0.1`, with a port other than 80.
- `trust` is a JSON file, found from the folder of the configuration. It names the
  publishers, builders and reviewers you accept, and holds only their public
  keys. `#MarketplaceTrust` in
  [`marketplace.cue`](../../packages/internal/core/registry/data-models/marketplace.cue)
  gives its fields. Nothing the registry sends can change it.
- A private publisher names one tenant and one organization ID, the last part of
  that organization's address in the console. Only its members see the entries.
- An entry's page also says, for each of the reader's organizations, whether its
  catalog allows the provider that the entry runs on, and the owner's reason. A
  catalog decides on providers, so it never decides on the entry itself. The same
  decision applies to both names of a provider, such as `cloudflare` and
  `@hobo/cloud-cloudflare`. An answer that cannot be
  given is shown as such, never as allowed.
- The pages only show entries. They install nothing.

Without `marketplace` the console has no marketplace pages.

An owner decides under Catalogs which providers the organization's projects may
use: those installed in this HoBo home and those that HoBo can deliver to.
[Organization catalogs](#organization-catalogs) says where a decision applies.
A provider with a package name and a short name, such as `@hobo/cloud-cloudflare`
and `cloudflare`, is listed once, and the decision applies to both names.
CI runner hosts and providers of your own Yards are not listed, so the rule for
providers without a decision applies to them.

The Audit page shows an owner who did what, when and to which resource in an
organization and its projects. It shows what happened to a deployment while the
person who held it was a member, and what whoever added the project did before
they first joined. What a person did between leaving and rejoining stays hidden.
After the deployment passes to someone else, or its holder leaves, only requests
to erase a person still appear. Keep an old provider in `signIn` for as long as
you need the history of its accounts.

A person has one name in an organization, such as `login.example.com/ada`, and
another in a deployment, `user:ada`. Search for the part they share, `ada`.
Erasing one name does not erase the other.

To delete a project, its owner in the organization must also hold its deployment.
The console asks how to recover each resource that holds data, then runs the same
teardown checks as `hobo down`. It destroys resources itself only when the command
was composed with a runtime that needs nothing from the project, such as
`createComposedHoboCli({ yardRuntime })`. Otherwise the deletion fails and says to
run `hobo down` in the project. Continue the deletion in the console afterwards.
A project that HoBo CD delivers can be deleted only from a console composed with that
CD runtime.
A project with budgeted hosting cannot be deleted in the console, because its
shutdown is not recorded where the console can check it. Run `hobo down` in the
project, then archive it in the console. A deployment that HoBo did not record in this home,
such as one started with a local `hobo up`, is not listed and keeps running.

Organizations, project settings, catalog decisions and capability reviews are
kept in `$HOBO_HOME/console`, beside the recorded deployments.
`--home` cannot name another home. Sessions are in memory, so a restart
signs everyone out. Run one instance for each home.

### Show a local deployment to its owner

Run `hobo serve control` from the project of an
[approved local container Bindle](#approved-local-container-bindles) to see what
is running, what failed and what to do next. Use the same HoBo home as
`hobo up`. The command prints a sign-in link. Open it on the same computer
within 10 minutes. It works once, and the session ends when the command stops.
The link appears only in an interactive terminal, so an agent or a log does not
receive it. Anyone who can read that terminal can use it first.

The page works on `127.0.0.1` only. The project supplies the checks. Its
`package.json` exports `./application` as a path, or with an `import` or
`default` path. Its `localObserver({ scope, project, confirmedByOwner, hoboHome, dataPath })` returns an
`ApplicationObserver` from `@hobo/ui-control-api`. HoBo runs that module with
your permissions, as it does the Bindle. Without that export, without both a
container approval and a [`localInstallation`](#install-from-the-owner-page), or
when the project is signed in as an account that does not own the deployment,
`hobo serve control` serves no operations page of its own. If the module
fails to load, the command says so and serves everything else.

#### Install from the owner page

A Bindle can let its owner install it from this page. Its `./application`
module also exports `localInstallation`:

```ts
export const localInstallation = {
  name: "Nod",
  terms: ["Nod runs in containers on this computer."],
  async prepare({ hoboHome, signal }) {},
};
```

`terms` are the plain sentences the owner reads before starting. `prepare`
downloads and builds what the Bindle needs and records its container approval.
It must stop when `signal` aborts, and throw an error whose message names the
next action. `localObserver` must return a fact before the first install too,
for example that the application is stopped. Before an approval exists, HoBo
loads the module only on Linux, for an owner in their own terminal, in a project
that has a `local.compose.json`. HoBo then runs the same deployment as `hobo up`, with the same
approval, owner store, checks and receipt.

The page shows each step, the possible charges and what to do after a failure.
A local install reserves and bills nothing. HoBo refuses it if the project, your
HoBo profile or an environment variable selects a hosted target. Only a signed-in owner can start
it. Reloading the page, a second click or a second `hobo serve control` joins
the running install. Keep the command running until the install finishes. If it
stops, run it again, open the new link and continue. Finished preparation is
kept. **Open my** application appears once it answers and its address asks for
sign-in.

To send someone here with an application chosen, link to
`http://127.0.0.1:8790/operations?app=<Bindle name>`. The page keeps the choice
through sign-in and says so if it manages another application. The link only
selects. It never starts an install.

If the approval makes this a trial, the terms on the page say when it ends, what
HoBo then deletes and how to keep it.

#### Sign in to the application

If the approval names an `accessSecret` and the application is open, the page
offers its sign-in value to the owner:

1. Select **Get sign-in value**. HoBo signs in to your
   owner store, which can ask you to confirm. The page names
   the address that the value is for.
2. Select **Show it once** within two minutes. The page shows the value for one
   minute.
3. Copy it, select **Open my** application and paste it into the application's
   own sign-in form.

HoBo reads the value from the owner store when you show it, so a value replaced
by `hobo up --rotate-access` is the one you get. HoBo keeps no copy in a file, a
link or a log. A handoff ends when it is used, when it expires, when you ask for
another one, when the application's address changes and when the command stops.
Another account gets nothing. If the store cannot be read, the page says so and
the terminal says why.

Every handoff shows the same value until `hobo up --rotate-access` replaces it,
so a copy that you leave somewhere keeps working. To sign in on another device,
ask for the value again. A rotation replaces it and restarts the application, which ends the sessions that
used the old one if the application ties them to it.

#### Change a running deployment

The page offers these changes after you review and approve each one:

| Change | What happens to the approved containers |
| --- | --- |
| Pause | All of them stop. Containers and volumes stay. |
| Restart | All of them stop, then start in dependency order and must become healthy. Another restart is refused for five minutes. Not offered while the disk is full or a certificate has failed, because a restart fixes neither. |
| Resume | They start in dependency order and must become healthy. |
| Retry | Unhealthy services restart, then stopped ones start. Healthy ones keep running. |
| Delete | They stop. HoBo then deletes the containers, networks and volumes it created, with all their data. This cannot be undone. |

**Plan deletion** lists each item that goes and each item that stays, as
`hobo down --delete` does. The approval covers only the listed containers,
networks and volumes, so a change to them needs a new plan. The page offers no
deletion if the deployment was started with another HoBo home. A deletion that cannot be confirmed shows
what is left. Plan another one to remove the rest.

A container that the approval does not name makes the change fail before
anything stops or starts. Restart, resume and retry also refuse a network, mount, port or
privilege that differs from the approval, as `hobo up` does. They also refuse
once a trial in the folder has ended, and stop the containers if it ends before
they are healthy. Pausing does not extend a trial. Changes wait for a
running `hobo up` or `hobo down` of the same project, and stop without acting if
it replaced the containers. The page says that a change failed, and the terminal
says why. A refresh only reads. If this command stops during a
change, the page calls the result uncertain. Run the command again, check the
state and plan a new change.

While the command runs, it checks the deployment once a minute. It checks
nothing until an install from this page has finished. Failed checks
add up to one alert each for a full disk, an unreachable address and a failed
backup. The alert shows on the page, survives a restart of the command and
clears on the first good check. HoBo sends alerts to nobody and checks nothing while the command is
stopped. Each alert counts up to about 1,000 failed checks.

HoBo does not back up local container volumes itself. The page shows a backup
result only when the application reports one. A failed backup raises an alert,
and the next completed one clears it. **Completed** means that the backup
finished, not that a restore of it was checked. Without a result the backup shows
as unknown and raises no alert. To report one, the exported `localObserver`
receives `hoboHome` and returns `backup` with `backupCompletedAtMs`. Its `guides`
can link to the steps for a backup.

**Preview report** builds a redacted support report. Review it, then download or
erase it. It stays in the memory of this command for up to 24 hours, so it is
also gone when the command stops. HoBo sends it to nobody.

Resume from the page before you run `hobo up` on a paused deployment, or run
`hobo down` first. After `hobo down` no container is left, so the page offers only
the deletion of the volumes that remain. Run `hobo up` to start again with the same volumes. While a deployment
is paused, `hobo status` reports it as not serving. Restore and renewal
are not available here.

Configure `composeHoboMcp({ operations, ... })` with
a function resolving a fresh host for the authenticated principal on every
call. The CLI owner session is never reused as an agent grant.
For signed workload access, use `createAgentOperationSession(host, identity, source)`
with the existing identity service and an in-memory SVID reader. It rechecks the
signature, audience, tenant, agent subject and tool capability on every CLI
call. MCP callers can supply the verified SVID subject from `resolveAuthContext`.
Direct caller IDs must match the authenticated subject. An agent may also
use its exact gateway subject as the principal ID, or its short ID if that
subject names the same tenant and agent. The binding rejects delegation.
The consumer test exhausts 128 combinations of tenant, principal kind,
subject and identity aliases for the owner and an agent.

Review the returned action and rollback before forwarding a proposal's
approval object to the owner. Approval and execution are separate requests.
The SDK reference documents the allowed actions, five-minute expiry,
spending cap in millionths and audit lookup. Use `inspect` with the original
operation ID after any interrupted delivery.

A result of `denied`, `refused` or `unavailable` exits with an error, and so does
a change that ends `failed` or `unknown`. An `inspect` that reads such a change
exits with 0 and shows its status, unless `--quiet` hides it. For `unknown`, the executor named in the plan can send the same
`execute` request again. It only checks the deployment and never repeats the
change. If a later operation has started, the result stays `unknown`. Use
`diagnose` instead of trying again.

The TypeScript command handler shares the SDK’s generated Protobuf and CUE
parser. `test/operations.test.ts` replays one decision through the SDK,
CLI, MCP, console and API. It checks concurrent delivery and refusal paths
alongside the SDK, MCP and control API PACT fixtures. Set
`PLAYWRIGHT_CHROMIUM_PATH` to run the narrow-screen browser case on a
machine without a Playwright browser installation.

Composed binaries: `dist/bin/hobo-launcher.js` (product `hobo`, which loads `dist/bin/hobo.js` for a verb) and `dist/bin/hobo-mcp.js`; the `hobo-cli` image bundles all three.
`createDefaultYardRuntime()` without a `dataDir` keeps its throwaway event store in a
`hobo-yard-*` directory under `TMPDIR` that the process owns and removes when it exits,
an uncaught error included (`src/owned-temp-dir.ts`). The `hobo` binary instead passes a
persistent data directory under `HOBO_HOME`; `hobo-mcp` and `createComposedHoboCli()`
use the temporary default. Every command names the HoBo home by one rule,
`resolveHoboHome` from `@hobo/core/hobo-home` (`defaultHoboHome` here delegates to it):
`HOBO_HOME` when it is set and not blank, trimmed and with a leading `~` expanded, else
`.hobo` under the user's home. A relative `HOBO_HOME` is refused, and a blank one counts
as unset, so `HOBO_HOME= hobo station init` uses `~/.hobo`. The wasmtime probe looks
under that home's `tools/`, where `hobo add` installs it. `hobo dev` serves from the same
resolved home; no CLI source reads `HOBO_HOME` itself (`test/hobo-home-one-rule.test.ts`
holds that). `hobo fleet` keeps its sign-in, enrollment and keys in `fleet/` under that
home unless `HOBO_FLEET_HOME` names another directory. The `hobo` binary
prepares that home before a verb that composes the local Yard runs: it creates it, and a
directory `--home` names, readable by their owner only (`0700`); a directory that already
exists keeps the mode it has. `hobo doctor`, `hobo cd`, `hobo fleet` and the relay
verbs of `hobo ci` compose no local Yard and create what they store themselves. A home
it cannot use ends the run with `hobo: cannot use a HoBo home:`, the reason, and what to
set. `hobo --help`, a usage error and a verb `hobo` does not have (`hobo bogus`) run no
verb and write nothing to the home, nor to a directory `--home` names; their runtime uses
the temporary default. A `dataDir` you pass is yours and is never removed. As entry
points, the binaries also remove owned temporary directories (and the live Pulumi lane's
workspace) on SIGTERM, SIGHUP, SIGINT or SIGQUIT (`removeOwnedDirsOnSignals`). A host
that composes this CLI in its own process can opt in to the same removal through that
export of `src/cli.ts`.
When nothing else in the process listens for the signal, the directories are removed and
the signal raised again, so the process still ends by it (status 128+n). When something
else handles the signal (`hobo serve control` stops gracefully on SIGTERM and SIGINT and
exits 0), that handler decides how the process ends, and the directories are removed on
`exit`. The library itself installs no
signal handler, so a host that embeds it keeps its own signal handling. SIGKILL and a
crash are out of reach.
Canonical verb list: `CANONICAL_VERBS` in `@hobo/cli-shell` (`packages/internal/core/cli-shell/src/verbs.ts`).

### Owner store session over MCP

Setup refusals check and audit the caller’s tool authorization before returning handoff or argument guidance. These checks never invoke the CLI.

`hobo-mcp`'s `choose_secret_store` connects the owner's secret store when a task
needs it (`src/mcp-store-choice.ts`, `src/owner-store-session.ts`). It asks the owner
through MCP form elicitation or the `ui://hobo/store-choice` MCP App, never through tool
arguments, writes the choice to the owner's locator for the project `cwd`
(`ownerLocator` in `@hobo/ci-cli`), and signs in with `signInOwnerStore` over the MCP
owner channel. Opened stores stay in the server's memory, keyed by project and CI/CD
family.

Within the same HoBo MCP session and canonical project, `hobo cd up` and
CD deployment credential reads automatically reuse a connected CI store,
including one restored from pairing. A relay login can supply short-lived
credentials when there is no connected store. If the shared store fails to
open, deployment stops. Use `choose_secret_store` to connect CI to CD's
existing sign-in or to choose another store. Each family has its own write
guard. Bitwarden uses the same project or collection
and 1Password uses the same vault. Folder-based stores retain the requested
family's folder. GitHub App reads use the connected CI store and require
linked access for CD. The second connection lives
only in memory and ends when the original sign-in is revoked or replaced.
The owner can select another account or vault through the same tool with
`reselect: true`. Existing choices take priority. Start the trusted server
with `hobo-mcp --separate-owner-stores` to require independent selections
for CI and CD. Embedders set `ownerAccess` to `"separate"`. Delegated CD
hosts always disable reuse. Tool requests cannot relax host policy.

Its `credentials(cwd)` is the `@hobo/cd-core` `CredentialResolver` that `hobo cd` passes to
the CD runtime: `owner://<NAME>` reads the store's CD entry and is the only locator it
resolves; an `env://<NAME>` locator is refused with a pointer to `choose_secret_store`,
because the process environment never holds credentials. Hostinger's resolvers receive
the owner's `HOSTINGER_API_TOKEN` only in their request header. `choose_secret_store` tool results and `ownerSecretsStatus` carry only
`established`, an optional agent-vault summary, and an optional relay session hint —
never which third-party vault is selected. In the CLI, `hobo doctor --json`
reports the project's CI and CD connections separately under
`ownerStoreSessions.ci` and `ownerStoreSessions.cd`. Both fields contain only an
`established` boolean. The legacy `ownerStoreSession` still describes CD alone.
Doctor reports open connections without opening another one. To use the other
family, call `choose_secret_store` with that family. HoBo tries eligible access
first. With the MCP owner host, doctor checks pending changes before
checking connections. It suggests `choose_secret_store` only when neither
connection is open and both checks are clear.

If a check needs attention, `ownerStoreRecovery.ci` or `ownerStoreRecovery.cd`
gives a status and next action. During recovery, `established: false` means
access is withheld. Keep the saved sign-in.

| Status | Action | What to do |
| --- | --- | --- |
| `write-pending` | `wait-for-store-operation` | Let the current save finish. A shared CI or CD session resumes only after its original checks pass. |
| `receipt-missing` | `reconcile-store-operation` | Do not repeat the write. Check for the [original receipt or independent delivery](#deliver-when-the-original-receipt-is-unavailable). |
| `check-unavailable` | `check-store-guard` | Check access to the owner’s private state directory. |
| `project-unchecked` | `check-owner-project` | Use the same working directory as the owner host’s project. |

The normal guard check can finish local cleanup for a matching completion
record. It cannot confirm a write without that record. Doctor makes no
provider request to check a store. An authorized assistant can prioritize
`check-store-operation` without receiving store names or receipt details.

When a new sign-in requires private input, ordinary MCP forms can confirm
choices and approvals. They cannot
collect credentials. Use an existing owner session, HoBo's private device
handoff or the sealed `capture_secret` MCP App. With URL elicitation and
MCP Apps available, HoBo can open a provider link before capture. The
owner completes sign-in in the provider's browser. Resume the same operation
after capture. A missing private channel returns a status such as
`secure-form-unavailable` or `HOBO_MCP_OWNER_FORM_UNAVAILABLE`. Standard hosts seal the original sign-in beside the
owner's write guard for later runs in the same scope. Browser pairing keeps
both connections in memory for the active session. A `sign-in-needed` result carries only a refusal code, not a vendor-specific
message.

`store_owner_entries` is the optional later step that joins a Hostinger fleet: it fills the store with the provider entries HoBo reads
(`HOSTINGER_API_TOKEN`, `HOSTINGER_ARC_KUBECONFIG`, `HOBO_CI_ACCOUNT_TOKEN`, in `mcp-owner-entries.ts`): one private owner prompt per missing entry,
each value checked for shape and written with the selected family's session. Pass
`family: "ci"` for the CI store; the default is `"cd"`. Values go to `entries(cwd).write`,
never returned. It needs a private owner channel and an established session. The server
declares `tools.listChanged` and sends `notifications/tools/list_changed` after
`notifications/initialized`, so a host that reconnects to a restarted server lists
its current tools.

Each verb tool in `tools/list` carries a `title` and MCP `annotations` derived
from its role (`mcp-tool-annotations.ts`). Read-only, diagnostics, observer
and observability roles, and every tool of a monitoring server except operator
controls, declare `readOnlyHint: true`, so hosts can run and cache them without
a write confirmation. `down` and `erase` declare `destructiveHint: true`.

## Execution labels

`plan`, `up`, `down` and `dev` say where they ran and return the same record in
`data.execution`. `src/execution.ts` picks it from the runtime the CLI selected:

| Label | When |
| --- | --- |
| Local emulator | HoBo's local worker serves the app. This is the default. |
| Runs on this computer | The Bindle runs in your approved local containers. |
| Live, not verified | A cloud target, a remote broker or a rented server does the work. |
| Simulation | A caller injected a test runtime or a mock broker. |
| Not known | A delivery runtime brings its own executor. |

`plan` and `--what-if` also say that nothing changed. `up` and `down` read the
component host from the deployment, so both show the same label. The MCP
server runs the same commands, so its tools label a project the same way.

## The definition `plan` and `up` use

On this computer both use the source Bindle, because `up` has to run its code
and `hobo.bindle.json` holds none. `plan` shows the same preview as
`up --what-if`, plus costs, and lists the resources in `data.resources`:

| Files in the project | `plan` and `up` |
| --- | --- |
| Source only, or both and they agree | Use the source. |
| Both, and they differ | Use the source and say that `hobo.bindle.json` does not match it. |
| `hobo.bindle.json` only | Refuse with `HOBO_UP_NO_BINDLE`. Add `src/bindle.ts` to continue. |

The cost after a trial that `hobo offer` quotes follows the same rule. A budget
policy in either file still stops a local `up`. For a cloud Yard, both
commands use `hobo.bindle.json` when it is present and compile the source when
it is not. With a remote broker selected, `plan` reads that file in the same way
and does not know where the broker will run the Bindle.

## Command session enforcement

The installed `hobo` launcher defaults to `HOBO_SESSION_MODE=required`.
Unrecognized modes fail closed. Internal runtime entry points for offline
tests and embedded callers must opt in explicitly. Deployment authorization
and broker checks always apply. Servers must enforce their own access rules.

### Local containers without a hosted sign-in

`hobo up` and `hobo down` skip the hosted sign-in for a project whose local
containers you approved on this machine. They need no relay or OIDC issuer.
The exemption applies only when all of these are true:

- The approval file under `local-containers` in the HoBo home is valid for this
  project. Your account owns the file and its folder, no other account can read
  them, and neither is a symbolic link.
- `--cwd`, `--home`, `--what-if`, `--delete` and the output options are the only
  options given. Any other option, such as `--broker`, `--camp`, `--to` or
  `--rotate-access`, keeps the sign-in.
- No broker, Camp or cloud target is selected by the HoBo profile or an
  environment variable. The variables are
  `HOBO_BROKER`, `HOBO_BROKER_URI`, `HOBO_CAMP`, `HOBO_PULUMI_LIVE`,
  `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `VERCEL_TOKEN`.
- The HoBo home has no Yard deployment recorded under the project's name.
- No OIDC issuer is configured. A configured issuer still needs `hobo login`.
- The project has no accepted offer for a dedicated server and no such server.
- No account is signed in to the project. A saved project session keeps the
  sign-in.

If any of these is unclear, such as an unreadable profile, the sign-in stays.
Every other command keeps it, including `hobo ci`, `hobo cd` and `hobo claim`.
The one exception is `hobo claim status trial` and `hobo claim finalize trial`
for a local trial recorded in this folder, under the same conditions and only in
the default HoBo home. They cannot reach a hosted claim.
An exempt run can only use the approved containers. It still obeys an offer
you accepted or declined. If the target or the
approval changes after the check, `hobo up` deploys nothing and reports
`HOBO_LOCAL_APPROVAL_CHANGED`. The same happens when an old approval remains but
the Bindle no longer uses local containers; delete the approval file it names.
`hobo down` skips the sign-in only for a container deployment. A Bindle that
declares secrets still opens your CD owner store.

### Choose a sign-in provider

With a federated issuer, run `hobo login providers` to list the configured choices or
`hobo login providers --json` to read `data.providers`. Use a listed name, for
example `hobo login google` or `hobo login github`. With named providers configured,
bare `hobo login` lists the choices and waits for an explicit selection in a new
invocation. A denial ends that attempt. HoBo never switches identity providers
after a failed login.

Operators configure the HTTPS `HOBO_OIDC_ISSUER`, a shared `HOBO_OIDC_AUDIENCE`
and `HOBO_OIDC_PROVIDER_CLIENTS`, a JSON object mapping each lowercase name to a
distinct public device client ID. For example, `{"google":"web-google","github":"web-github"}`
requires two registered clients. The issuer must enforce the named upstream for
each client and issue HoBo-compatible identity claims for the same audience.
Only advertise `chatgpt`, `claude` or another name when the issuer actually supports
that route. Never put secrets or inference credentials in this map. Selecting an
identity does not choose an inference harness or confer GitHub App permissions.
Omit the map to retain the single-issuer or relay flow. A token may omit `nbf`, as
Keycloak's do. HoBo checks `nbf` when present.

Use HTTPS for the issuer, discovery endpoints and device verification link.
Specify the final endpoint URLs because HoBo does not follow redirects during
the grant or when verifying a saved session. The issuer may include a path.
Omit credentials, query and fragment from its URL. If HoBo rejects the issuer
or the account claims, correct the issuer settings and retry. The previous
profile stays in place.

The binary starts owner sign-in on demand at `https://hobo-ci.vercel.app`.
`hobo login`, `hobo ci` and `hobo cd` accept an explicit `--relay` HTTPS
origin. Choose only a relay you trust. Complete GitHub approval in your own
browser. The link and code appear together on stderr; on a terminal the CLI
also opens the link with `@hobo/ci-cli`'s `openInBrowser`, the same opener the fleet
sign-in and GitHub App setup use. With `--json`, stdout
contains the final result. On-demand sign-in replaces an expired code
once. Denials stop the command immediately. The pending command continues once after
approval. The relay session and its credentials live in the current process
and end on close or expiry. A separate invocation will need its own approval.
Use a configured OIDC issuer and `hobo login` for a reusable profile. Replace
legacy fixture profiles by signing in again. If discovery or verification
fails, restore issuer access before retrying. Remove the profile session
and revoke its token at the issuer to end OIDC access.

To set up a project without a configured issuer, store or working relay,
run `hobo ci up --hand-off` or `hobo cd up --hand-off`. The CLI prints one
private `HOBO_OWNER_PAGE` invitation to stderr and waits. Keep the invitation
private. For a remote agent, use the host's private port forwarding to reach
the same loopback address and port. Review the command, then choose the store
in HoBo's form. Only the approved command can continue in this process.
Closing the session discards its store connection. Use HoBo MCP's
`choose_secret_store` for a session that spans multiple commands.

This first-use path accepts only `--cwd` and `--json` in addition to the
exact hand-off command. Unattended jobs, explicit relay selection and
deployment commands still require their usual verified access.

If the relay reports `HOBO_RELAY_LOGIN_NOT_CONFIGURED`, the command stops.
Ask the relay administrator to finish setup. For commands without `--relay`,
you can use `hobo login` with a separately configured OIDC issuer.

CI never waits for device approval. In required mode use a verified OIDC
profile or the configured project store with workload identity for CI and
CD. A failed store lookup or an unavailable relay prevents the command
from running. Help, source inspection, diagnostics, recipe discovery,
planning and agent token recovery remain available. Sessions grant no
model access by themselves. The embedding host authorizes each inference
turn separately. For managed `ci serve` with an agent block, inject
`ciAgentHost` with trusted configuration, engine authorization and a lazy
runner. If the owner supplies a `queueProfile`, it must permit the `relay`
host, the full engine chain, and the configured publishing and token limits.
A host using Codex can compose `codexAgentHost` with `inferenceGrant`.
Without a host, use `--no-agent` for deterministic CI. Repository configuration
alone cannot enable managed inference.

### Migrating CI engineering schedules

Existing `agent` blocks, including `mode: "apply"`, keep their queue behavior
when the host omits `engineering`. They grant no new review, stewardship,
analytics or issue permissions. To opt one installation in, bind the existing
`ci serve` host to its repository and `--installation-id`. Return a
`CiEngineeringSchedules` object on the trusted host ports, or pass it to
`codexAgentHost`. Keep the project configuration and independent owner
approval for the engine chain. An embedded host can start with this preview.

```ts
const engineering: CiEngineeringSchedules = {
  mode: "dry-run",
  queueEnabled: () => false,
  authorize: (role, target) => grants.permits(role, target),
  schedules: {
    review: { intervalMs: 60_000, enabled: () => flags.review, run: review },
    stewardship: { intervalMs: 120_000, enabled: () => flags.stewardship, run: stewardship },
    analytics: { intervalMs: 900_000, enabled: () => flags.analytics, run: analytics },
    issues: { intervalMs: 3_600_000, enabled: () => flags.issues, run: issues },
  },
};
const ciAgentHost: CiAgentHost = async (target) => ({
  ...await approvedQueuePorts(target),
  engineering,
});
```

The host supplies the grant lookup, flags and role callbacks. With no mode
specified, the service defaults to dry-run. It reads pull evidence and emits
`agent.preview` progress records with the role, PR number and head SHA.
No queue pass or role callback runs. The preview uses a separate journal
so an observed revision remains eligible after promotion.

To exclude generated files from review, supply
`generated(connection, baseSha, signal)` on the trusted host's
`CiEngineeringSchedules`. Return a promise for a set of repository-relative
paths from the approved base revision. Use an empty set when no files are
generated. Return `undefined` if the list is unavailable so the scheduler
retries the pull request later. Without this callback, review considers
every changed file.

For live operation, set `mode: "execute"` and enable only approved roles.
Use `queueEnabled: () => flags.queue` with an independent queue grant.
The relay's existing tick sets the polling resolution. Each role's interval
is between 10 seconds and 24 hours. An optional `events` port supplies the
GitHub App bot's numeric `ownActorId` and `subscribe(receive, signal)`.
Forward the original GitHub event name, raw body and `X-Hub-Signature-256`
to `receive`. Detach the listener when the signal aborts. Signed events for
this installation and repository trigger reconciliation on the next tick.
Self-events and duplicate deliveries are ignored. Periodic polling continues
without an event source.

Each callback receives evidence and an abort signal. Bind a separate,
least-privileged publisher to each role. Recheck the current head and grant
before publication and respect cancellation. Keep protected workflow changes
as proposals for human review. The scheduler hands out no credentials, shell
or repository mutation port. A failed callback emits `agent.schedule_failed`
with the role and waits one interval before retrying.

For an emergency pause, revoke the relevant grant or set its flag to false.
Stop the service to abort active callbacks. Restart with `--no-agent` to
keep deterministic CI running alone. To downgrade, stop the service, remove
`engineering` from the host, and restore the previous approved queue settings.
Keep the evidence journals under `HOBO_HOME/ci/serve/agent` for a later
upgrade. Legacy queue startup ignores them.

### Bounding the roles with a signed pilot

Add an optional `pilot` to the `CiEngineeringSchedules` object to cap the
roles with a signed scope. Without it nothing changes.

```ts
const engineering: CiEngineeringSchedules = {
  ...approvedSchedules,
  pilot: {
    scope: signedScope,
    verifyScope: (scope) => releaseKey.verifies(scope, signature),
    window: () => quotaLedger.currentWindow(),
    observations: () => quotaLedger.observations(),
  },
};
```

The scope must name the served repository and installation, or startup fails.
The pilot never adds a grant. A role also needs `authorize` and its own
`enabled`. In dry-run, `observe` permits a preview of every role. In execute
mode `observe` permits `analytics`, `comments` permits `review` and
`stewardship`, and `issues` permits `issues`. The queue keeps its own grant.

A pause, an expired scope or window, an unreadable window or a rejected
signature stops every role and aborts the running ones within a second. Used
up tokens, comments or issues stop only new runs, so a run in progress can
pass a limit unless the publisher reserves quota before each write. Each quota
in the record reports the amount over its limit as `exceededBy`.

`hobo ci serve` prints an `agent.pilot` progress record when it starts serving
and after each relay tick that changed it. The record holds `permitted`, `paused`,
the `quotas`, the health of each role, the `evidence` reads and the host
`telemetry`. Each entry from `observations` carries the time it was recorded
as `atMs`. Entries from before the current window are left out. A `waiting`
or `failed` entry stays the role's state until a later relay tick runs the role
again. The newest host entry for a role wins, so while any pull request waits,
record `waiting` last. An `agent.pilot_unavailable` record means the window could not be
read or does not match the scope.

`window` and `observations` are called synchronously, at least once a second
while a role runs. When the ledger is in a remote store such as Redis, keep a
local snapshot, refresh it several times a second, and throw once it is stale.
The allowed age adds to the second that a pause needs to abort running roles.
A throw stops every role until the store answers again.
Refresh the snapshot after you record a role's state, before the role returns.
Otherwise the record shows `completed` until a later tick, and a role that runs on
every tick can hide its state each time.

## HoBo's relay (`.hobo/hobo.json`)

`.hobo/hobo.json` is HoBo's own project config, separate from the HoBo CI
config in `.hobo/ci.json`. It names HoBo's general relay, `relay.origin`, and
optionally a relay of HoBo CI's own (`relay.ci`) and of HoBo CD's own
(`relay.cd`); each defaults to the general relay. Every value is a bare https
origin. The committed general relay is the production origin the HoBo CD
pipeline deploys the relay to (`RELAY_PLACEMENT.productionOrigin` in
`apps/relay/deploy/yard.ts`), and `scripts/test/harness-mcp.test.ts`
fails when the two differ. `loadHoboRelays` in `src/config/hobo-config.ts` resolves
all three (`loadOptionalHoboRelays` reads none from a checkout without the
file); the schema is `data-models/hobo_config.{cue,proto}`. `hobo ci` takes
`relay.ci` for a `.hobo/ci.json` environment that names no `relayOrigin`. HoBo
CD calls no relay route and resolves no relay, so `relay.cd` has no reader
yet. Agent
harnesses reach the general relay's MCP endpoint, `<relay.origin>/mcp`, as
`hobo-relay` ([docs/development/agent-tooling.md](../../docs/development/agent-tooling.md)).

## CLI verification and remote deployment safety

### Budgeted cloud hosting

`createHostingBudgetAuthorityBridge` connects `@hobo/control-plane` planning and durable
hosting transitions to the broker's shared SQLite budget authority. The host
supplies tenant-scoped planning evidence, independent revalidation, a trusted
clock, and final provider-account/entitlement settlement evidence. Paid charges
and shared credits are reserved together before deployment facts are published.
Each charge stays with its source or destination billing account; credit scope
and cost class remain part of the pinned plan. Hosting free-tier snapshots,
claims and settlement evidence use the explicit `allowance` entitlement kind;
a snapshot row or settlement claim without a kind is refused.
Fenced settlement evidence is signed with each claim's explicit kind.

Execution adopts the gateway's existing reservation through an atomic claim.
Another transition cannot spend the same authorization. A lost provider response
keeps the hold until observation establishes the outcome; settlement requires
retirement and final usage evidence. The default offline runtime does not infer
provider prices, billing bounds, or final invoices. A hosting integration must
supply these trusted ports and the effects/resilience-aware execution adapter.

`test/hosting-budget-authority.test.ts` composes the actual gateway, transition
journal and two SQLite authority connections. It covers admission races, shared
free allocation, tampering, restart, reservation adoption and final settlement.
The wire contracts and CUE/PACT fixtures live with `@hobo/control-plane` and
`@hobo/economics-broker`; these offline tests do not verify a live provider API. See the
[hosting transition design](https://github.com/Hobo-Labs/HoBo/blob/3e96e0a51e5f0d286cd9639898913ae0d304c8ba/docs/design/hosting-budget-transitions.md).

`configureHosting` may also return `billing`, a store from
[`@hobo/economics-billing`](../../packages/internal/economics/billing/README.md). Each
deployment is then checked against the tenant's plan before it reserves budget,
metered once when its reservation settles, and refused when the tenant has no plan.
A move to another provider counts as a deployment. A teardown or a restored
deployment is never limited or billed.
`hostedCiPlan(billing)` gives the CI hooks the same plan and store. Without
`billing` nothing is metered or limited. HoBo ships no plans or prices.

### Run a metered host

`hobo serve hosting [--port 8792] [--host 127.0.0.1] [--home <path>]` starts
`createProductionYardRuntime` with billing and keeps its state in
`<home>/hosting`. It reads these entries from the CD owner store once, at start.
Restart it after you change one.

| Entry | Value |
| --- | --- |
| `HOBO_HOSTING_HOST` | The host's settings, below |
| `HOBO_HOSTING_PLAN_TOKEN` | Bearer token of the CI plan endpoint: 32 random bytes, base64url. The relay holds the same value |
| `HOBO_HOSTING_TLS_KEY`, `HOBO_HOSTING_TLS_CERT` | PEM key and certificate for the origin's name |
| `HOBO_BILLING_DATABASE_URL` | The billing store's PostgreSQL |

```json
{
  "v": 1,
  "tenant": "operator",
  "origin": "https://plans.example.com",
  "storage": [
    { "tenantId": "acme", "resource": "db-1", "databaseUrlEntry": "ACME_DATABASE_URL" }
  ]
}
```

`tenant` is the operator's own hosting tenant. The host does not start when an
entry is missing, the certificate does not cover the origin, or the billing
database does not answer. SIGTERM finishes open requests, then stops.

- **CI plans.** `/v1/ci/plan` answers the
  [plan endpoint](../../packages/internal/ci/core/README.md#the-plan-endpoint) over
  HTTPS, so a CI relay without a database can refuse, queue and meter work. Every
  call needs the token and the origin's host name.
- **Storage.** Each `storage` entry names one customer's own PostgreSQL database.
  `databaseUrlEntry` is the store entry that holds its connection string. The host
  reads `pg_database_size` once in each UTC hour and bills that hour as
  `resource.storage` in `gb-month`: gigabytes of 1,000,000,000 bytes times the
  hour's share of the month. An hour without a reading is not billed. A reading
  the billing store did not accept is kept in memory and sent again every five
  minutes, so a restart during a billing outage loses it. The customer's plan needs
  a `resource.storage` meter, or the month cannot be closed.
- **Deployments.** The command has no source of provider quotes or approved
  deployment templates, so it refuses every deployment. A host that has them calls
  `serveHosting` from `@hobo/cli` with its own `configureHosting`.
- **Health.** `/healthz` answers while the process runs. `/readyz` answers 503
  while the billing store does not.

Web traffic that a hosted application sends is not measured yet, so it is not
billed. CI egress is.

`hobo broker billing --request <file>` operates that store. The file holds one
JSON document with an `action`:

| `action` | Other fields |
| --- | --- |
| `publish-plan` | `plan` |
| `subscribe` | `subscription`: tenant, plan, revision and first month |
| `end-subscription` | `end`: tenant and first month without a plan |
| `usage` | `period`: tenant and month; shows usage, plan balance and held reservations |
| `release` | `tenantId`, `admissionKey` of work that crashed |
| `close` | `period`; creates the month's invoice once |
| `invoices` | `tenantId` |
| `charge` | `invoiceId`; sends the invoice to Stripe |
| `reconcile` | `periodId`, `costBook`, provider `charges`, `observedThrough`, optional `tenantId` and `toleranceBasisPoints` |

It reads `owner://HOBO_BILLING_DATABASE_URL`, and for `charge` also
`owner://HOBO_BILLING_STRIPE_KEY`, from the CD owner store. `reconcile` compares
the month's metered usage at the cost book's rates with what the providers
charged. `test/hosted-billing.test.ts` runs the whole path against PostgreSQL with
fixture prices. No Stripe account or provider bill has been used.

`reconcile` also lists `unexpected` charges: a resource that cost more than its
metered usage allows, one nobody expected, or one in another currency. It checks
this before the month ends too. If there is one, it stops new deployments of every
switched-on public application on this host and names them in `stoppedReleases`.

`hobo broker release --request <file>` operates the release record that
[`@hobo/control-plane`](../../packages/internal/core/control-plane/README.md)
checks before a public application is deployed to a Yard, and before an update to a
different bundle. Its images must be pinned to a digest. `hobo up --broker` hands
the deployment to another host, which does not check the record yet, so do not
offer a public application through a remote broker. Running the application
on this computer, which is what `hobo up` does without a Yard, is not checked. The
file holds one JSON document with an `action`:

| `action` | Other fields |
| --- | --- |
| `publish` | `record`, with a `version` above the current one. Replaces the record and ends an earlier stop. |
| `stop` | `application`, `cause` (`cross-owner-exposure`, `unexpected-charge` or `operator`), `reportedBy`, `detail`. Refuses new deployments at once. Fails if this host has no record for that application. |
| `status` | None. Every action also returns each application's record, stop, active installs and current refusals. |

An agent may send `stop` and `status`, but not `publish`: that needs the owner's own
terminal. A process counts as an agent when it is `hobo-mcp`, or when
`HOBO_AGENT_ID` or an agent SVID is set. Existing installs are never stopped,
changed or removed.

The record is in the event store of the host that deploys, which for the `hobo` and
`hobo-mcp` commands is `runtime` in the HoBo home. `hobo-mcp` uses that same store
for deployments too, so an agent and the owner see the same ones.

`createProductionYardRuntime` is the async production composition. It requires a
caller-owned persistent directory and trusted clock. `configureHosting` receives
the same SQLite event partition used by the gateway and returns the actual provider
registry, authoritative budget bridge and execution configuration. Credential
leases and signed native financial readers can be acquired asynchronously before
any provider effect. The returned `hostingController` supports status, bounded
resume, cancellation and explicit bounded mutation resumption; `close()` closes
the event store without deleting its persistent directory.

`createResolverHostingTransitionProvider` drives shipped provider resolvers and
Station routing. Every source and destination resource requires independently
verified provider-funded or native finite-term liability evidence before the first
mutation. Soft quotas and local timers cannot prove a hard financial bound. A
successful move cannot release its hold while destination liability remains open.
A source or destination's native serving endpoint must also match the active
Station backends. Health probes use the same endpoint origin and serving path;
multiple routed endpoints require an explicit probe for each (`additionalUrls`).
A healthy response from another service cannot authorize routing. Missing native
ingress, including an IAM-only function without an observed HTTP ingress, refuses
cutover. Stock resolver execution supports stateless moves with pinned data;
state transfer requires a workload adapter that proves checkpoints, checksums and
write fencing, and is refused before mutation when that adapter is absent.

Final reconciliation remains available after a write deadline. Retirement requires
positive terminal absence and final billing evidence, including the exact native
physical identity; a 404 and a DELETE acknowledgement alone cannot settle a hold.

Native target names and durable resource receipts include tenant, deployment and
transition incarnation. Existing sources name their approved `sourceIncarnationId`;
a decommission names the creation transition of the target it retires. This prevents
an old delayed DELETE from destroying a newer deployment with identical content.
App Platform sibling component writes also serialize on the whole native parent
using a shared SQLite CAS lock. A lost response retains that lock; clock expiry
never unlocks an unknown native write.

Hosted `hobo down` sends each teardown once. It first checks everything that can
fail for every resource: destruction approvals, credentials, liabilities, routing
configuration and route status. If a check fails, it deletes nothing and names the
cause. Deletion then stops at the first error, so a database is never deleted after
an uncertain application delete.

A rerun never sends a teardown again. It only reads the provider. When a deletion
is not confirmed, `down` lists that resource as unverified: delete it at the
provider, then rerun `hobo down` to confirm. A finished teardown needs no new quote
or reservation; a rerun only checks its route again. After `hosting-cancel`, `hobo up`
stops and leaves the teardown to `hobo down`.

`down` never reports `destroyed` while a version of the deployment still runs. After
a failed upgrade was rolled back, it retires the restored version. That needs a
decommission template naming the restored artifact and its `sourceIncarnationId`;
without one, `down` refuses and names both.

- **Kept resources.** `down` deletes a resource only when a durable receipt shows
  that this deployment, or an earlier version of it, created it. A resource that was
  there before, pinned through `resourceIdentities`, is left running and listed as
  `resource.Kept`. Its bill is not part of the settlement. If the application itself
  or every resource would be kept, `down` deletes nothing and stays `needs-human`.
  When an earlier artifact, receipt or transition record is missing and no pin
  explains it, `down` refuses with `HOBO_HOSTING_EVIDENCE_INVALID`.
- **Failed first install.** `hobo up` leaves a failed first install in place. With no
  earlier version to restore, `down` revokes the route when the routing adapter
  supports it and deletes what the install created. The budget reservation stays held
  until the provider's final bill; rerun `down` to check it, and it reports
  `destroyed` once the bill is settled and nothing is unverified. The hold cannot
  settle by itself when the route stays unconfirmed, when the install stopped before
  the provider returned the identity of a resource, or when the plan names an earlier
  version although its source is empty; its owner then settles it by hand. If the
  provider reports a deleted resource again before the bill is settled, `down` lists
  it as unverified. Every data resource needs an entry
  in `destructiveResourceApprovals` before the install starts; otherwise the install
  has to be removed at the provider.
- **Routes.** `down` does not revoke the route of a retired version. A route counts
  as removed only when its adapter reports it inactive, or when the adapter does not
  know it and the recorded history shows that a first install failed before its route
  was sent. Otherwise it is listed as unverified and `down` stays `needs-human`, even
  after the final bill. An adapter that remembers only the routes of its own process
  cannot confirm a route from an earlier one, so check that route at the provider.
- **Blocked teardowns.** `resource.TeardownBlocked` gives the reason and the next
  step. A blocked retirement needs a decommission template with a new transition ID,
  and its old reservation stays held. Once the resources are confirmed deleted, no new
  template is needed: only the final bill is open.
- **Refusals.** Missing or mismatched teardown configuration is reported with a
  code (`HOBO_HOSTING_UNKNOWN`, `HOBO_HOSTING_NOT_CONFIGURED` or
  `HOBO_HOSTING_EVIDENCE_INVALID`) and the step that fixes it, before any deletion.

### Self-hosted control plane

The embedded local broker is the default. Hosted brokers, hosting relays, and
hosted identity services are not prerequisites for local placement or serving.
A network broker is selected only through `--broker`/`--broker-uri`,
`HOBO_BROKER`/`HOBO_BROKER_URI`, or an explicitly saved profile association.
That endpoint can be self-hosted; "remote" describes transport, not a mandatory
hosted service. There is no automatic fallback to a hosted broker.

When a caller supplies a Camp ID to embedded placement, HoBo captures it before
startup and sends it to the broker as an exact Camp request. A successful result
reports the broker receipt's fully qualified Camp ID; a foreign-Yard Camp is
refused. A rejection reports the original request even if the caller later edits
its options. A named Camp is not proof that it exists or meets its requirements.

The bounded Camp handoff model hides 36 same-state transitions, including changes
to the caller's original options. It trusts the broker's Camp check.

```mermaid
stateDiagram-v2
  s0: Placement requested
  s1: Camp request captured
  s2: Camp request sent to broker
  s3: Foreign Camp refused and identified
  s4: Camp approved by broker
  s5: Authorized Camp returned
  [*] --> s0
  s0 --> s1: capture the requested Camp
  s1 --> s2: send the requested Camp to the broker
  s2 --> s3: refuse and report the requested Camp
  s2 --> s4: approve the selected Camp
  s4 --> s5: return the approved Camp
```

The embedded local-process proof covers HoBo service fees for process
hosting only. An OCI or Wasm workload needs separate authorization. The broker
checks both declared and inferred requirements, including during admission.
Machine costs and third-party charges remain the owner's responsibility.

### Approved local container Bindles

On Linux, a container-only Bindle can use Docker Engine and Compose v2 through
the same `hobo up` and `hobo down` lifecycle. Run `hobo doctor` in the project
to check local readiness. The embedded broker requires a distinct zero-fee
proof bound to the request, graph, project snapshot and private approval.
A local `container` declaration alone grants no Docker access.

Declare each service with `b.container`, declare its dependencies with
`.dependsOn`, and expose one HTTP endpoint. Provide `local.compose.json`
with the same services, images and dependencies, a health check for every
service and one matching port on 127.0.0.1. Every private network must be
disabled, or internal and isolated from the host:

```json
"backend": {
  "internal": true,
  "driver_opts": {
    "com.docker.network.bridge.gateway_mode_ipv4": "isolated",
    "com.docker.network.bridge.gateway_mode_ipv6": "isolated"
  }
}
```

An internal network without these options still gives the host an address on it,
so every account on the computer can open every port of its containers. HoBo
refuses such a plan and names the network. The options need Docker Engine 28 or
later. Review the full project, including all image sources, before preparing
an approval on a dedicated local host.

To move an installation that was approved without the options, run `hobo down`,
add them to `local.compose.json` or update the Bindle to a version that has
them, approve the new file, and run `hobo up`. Docker cannot change the options
of an existing network, so HoBo removes the networks and creates them again. The
volumes, their data and the owner entries stay.

Keep the owner-only approval under
`$HOBO_HOME/local-containers/<sha256-of-canonical-project-path>.json`
outside the project. Its schema is `hobo.local-containers/v1`. It pins
the canonical project path, Compose digest, local image IDs, mounted file
digests, optional external assets and owner entry encodings. Relative file
mounts are read-only and served from the approved snapshot. A Docker socket
mount requires explicit approval of one private service. Even a read-only
socket mount gives that service control over the daemon. Treat that image
and every file it executes as trusted host code.

Before it reads credentials or starts anything, `hobo up` inspects the host
without changing it. `hobo doctor` reports the same inspection as
`data.localHosting.destination`. The inventory lists the Docker Engine
platform and version, free disk space, the loopback port, the firewall state
and the networks with outbound access. The plan marks each container, network
and volume as `create`, `reuse`, `adopt` or `refuse`. If the host is not ready,
`hobo up` returns `HOBO_LOCAL_DESTINATION_BLOCKED` with one next step.
It returns the same code when Docker Engine or Compose is unavailable, an
approved image is missing or the approval does not match the Bindle,
`local.compose.json`, mounted files or image tags.
`plan.blockers` lists every problem found:

| Blocker | Cause |
| --- | --- |
| `unsupported-architecture` | Docker Engine cannot run the platform of the approved images, natively or through registered QEMU emulation. |
| `unsupported-engine` | The plan has private networks and Docker Engine is older than version 28 or reports no version. An older engine would ignore their isolation. |
| `firewall-disabled` | Docker Engine runs with `iptables` set to false, so internal networks are not isolated. |
| `unknown-container-owner`, `unknown-network-owner`, `unknown-volume-owner` | A resource with a name this Bindle needs was not created by HoBo. |
| `earlier-approval` | Containers from an earlier approval remain and no worker runs them. |
| `adopted-volume-missing` | The approval adopts a volume that does not exist. |
| `adopted-volume-unsupported` | An adopted volume has driver options or stores its data outside Docker's own storage. |
| `adopted-volume-in-use` | A container outside this Bindle still uses an adopted volume. |
| `unsaved-data` | A service has a volume, but data that belongs in it would land outside: at the image's own volume inside or around it, or at a `PGDATA` that no volume holds. For example, `postgres:17` makes `/var/lib/postgresql/data` a separate volume, so a volume at `/var/lib/postgresql` does not hold its database. |
| `port-in-use` | Another container or program holds the loopback port. |
| `insufficient-disk` | A first install has less free space than the approval requires. |

If a first start is interrupted while a database creates its files, the volume
can hold an incomplete database, even if its health check passes later. HoBo
records in `$HOBO_HOME/local-containers` which volumes a start creates. It clears
the record when that start leaves their services healthy, or when the whole app
is ready later. If a service fails while the record exists, the error names those
volumes and the command that removes them. HoBo does not remove them. Do so only
if the database never started, because the command deletes everything in them.

HoBo also checks the containers that exist. If one keeps unsaved data, `hobo up`
stops before it changes anything and the service keeps running. Copy the data out,
then run `hobo down`. Use a new volume for the corrected path, because the earlier
one can hold leftover directories that a database refuses. A service without a
volume, or whose volume is unrelated to the paths its image declares, is not
checked.

The firewall state is `unknown`, and does not block, when the account cannot
read the Docker Engine process or its settings. Check `iptables` yourself then.
The free space check applies until HoBo has created the first volume. It is
skipped when every volume is adopted, because their data is already on disk.

The approval can hold an optional `destination` with two required fields.
`minFreeDiskMib` is the free space a first install needs, or 0 for no
minimum. `adoptedVolumes` lists volume keys from `local.compose.json` whose
data HoBo did not create, such as a restored backup. HoBo uses an adopted
volume, never generates new credentials over it and refuses any other volume
that it did not create.

The approval can also hold an optional `publicOrigin`: the exact HTTPS origin
that browsers use through a reverse proxy on the same host, such as
`https://nod.example.com`. A path, port, IP address or other scheme is refused.
HoBo puts it wherever an environment value in `local.compose.json` contains
`${HOBO_PUBLIC_ORIGIN}`, and refuses an approval whose origin no service
receives. Without `publicOrigin` the variable is the loopback address. The
published port stays on 127.0.0.1 in both cases, and HoBo's own readiness
request there sends the public `Host`. `hobo up` reports the origin as
`data.publicOrigin`. It does not check DNS, the certificate or the proxy, so the
origin in that result does not mean that the address works.

The deployment receipt records each resource with the origin `created` or
`adopted`. `hobo down` removes containers and networks. It lists the volumes
it kept with their origin in `data.kept`, and `--what-if` lists them in
`data.wouldKeep`. The list includes anonymous volumes, which Docker creates
when an image declares a data path that `local.compose.json` does not mount. The
next `hobo up` does not reuse those. For a local deployment,
`hobo down --recovery` is refused before anything stops, because `down` removes
no data volume.

Choose between pausing and deleting:

| Command | What it does |
| --- | --- |
| `hobo down` | Stops the services and keeps the volumes. `hobo up` continues with the same data and address. |
| `hobo down --delete --what-if` | Lists what a deletion would remove and what would stay. It changes nothing. |
| `hobo down --delete` | Stops the services, then deletes the containers, networks and volumes HoBo created, with all their data. It cannot be undone. |

Export or back up the data first if you want to keep it. `--delete` works only
for approved local containers, and only for the account that owns the
deployment. It prints the list and asks you to type a phrase that ends with a
code for exactly that list. Only the owner can answer, in their own terminal.
There is no flag that skips the question, and an agent session is refused. If
the list changes while you answer, nothing is stopped or deleted and you start
again. If it changes after HoBo began to stop the services, HoBo deletes nothing
more and says that the deletion is not finished.

A deletion never removes adopted volumes or anything else HoBo did not create.
For each item it leaves, HoBo names who holds it, when it ends, what it costs
and what you can do. An app can add its own items, such as backups: its
`./application` module exports `localRetained({ hoboHome })`, which returns a
list of `{ item, custodian, deadline, charge, next }`. Without that export, HoBo
says that the app does not list them. The items include the images, the owner-store entries and
the local approval record. Deleting an installation does not erase events a
provider already recorded, and it does not disconnect accounts you connected
separately.

If Docker does not confirm that everything is gone, the result is
`HOBO_LOCAL_DELETE_PENDING` with the items that are left. Run the command again
to finish. It asks again and deletes only what remains. From the first volume
it deletes until it is finished, `hobo up` refuses to start on the data that is
left. Once nothing is left, a
repeated deletion does nothing.

The worker launches without pulling or building images. HoBo generates
credentials in the selected CD owner store and refuses to replace missing
keys when data volumes exist. Container administrators can read the service
environment. Reapplying the same Bindle checks the authenticated lease,
container identities, isolation, health and HTTP response. Stop with `hobo down`
before changing the approved deployment. Named volumes and owner entries
survive shutdown. Keep backups of both.

Run `hobo up --rotate-access` to replace the sign-in credential. The approval
names it in `accessSecret`, which must be one of its `secrets`. HoBo saves a new
value in the owner store, restarts the services with it and keeps every other
credential and the volumes. The result names the owner entry to read and never
prints its value. HoBo saves the new value only after the running services pass
every check. If their worker is gone and containers remain, it changes nothing
and asks you to run `hobo down` first. A temporary deployment keeps its expiry. Once it has expired, or has less
than eight minutes left, add `--anonymous`. If the owner store does not confirm
sign-out, HoBo starts nothing. After a rotation has saved the new value it
continues and prints a warning instead. HoBo refuses to rotate when `hobo up` would deploy through a cloud
Yard or a remote broker.

`hobo up` also compares the credentials of the running services with the owner
store, using keyed digests over the authenticated lease. A changed access
credential restarts the services. Any other changed credential is refused, and
the services keep running, because new values cannot read existing data.
Services started by an earlier HoBo version report no digests. `hobo up` still
reuses them. Before you can replace their credential, stop them with
`hobo down`. The credential states are separate:

| Status | What HoBo found | What to do |
| --- | --- | --- |
| Deploys, and says it is continuing setup | Saved entries but no data volumes | Nothing for an interrupted first start. When restoring a backup, run `hobo down` and restore the volumes before use. |
| `store_unavailable` | Anything. No store is chosen, or its sign-in did not complete | Fix the cause that the error names, then run `hobo up` in a terminal. |
| `setup_unfinished` | No data volumes, and an entry is damaged or was not confirmed | Check the owner store, then run `hobo up` again. |
| `restore_required` | Data volumes or containers, but a data credential is missing or damaged | Connect the original owner store and restore its entries. HoBo creates no replacement. |
| `restore_unfinished` | An application's restore of this Bindle was interrupted | Run the same restore again. It removes what the interrupted one left behind. |
| `removal_unfinished` | A confirmed `hobo down --delete` stopped while it deleted the data volumes | Run `hobo down --delete` to finish, then `hobo up` for a new installation. |
| `restored_elsewhere` | A newer copy was restored from this Bindle or from a backup of it | Use the newest copy. To return to the original, stop every restored copy, remove the `HOBO_<ID>_ACTIVE_COPY` entry that the refusal names, then run `hobo up` in the original project. |
| `access_missing` | Data volumes or containers, and only the access credential is missing or damaged | Restore it, or run `hobo up --rotate-access`. |
| `access_unconfirmed` | The owner store did not confirm the new access credential | Check the owner store, then run `hobo up`. |
| `access_unapplied` | The new access credential is saved, but the services did not start | Fix the cause it reports, then run `hobo up` to apply the saved value. Add `--anonymous` if the deployment was temporary. |

`pnpm --filter @hobo/cli test:live live-local-containers` checks rotation (also during a trial), an
interrupted setup and a killed worker against the local Docker engine. It
builds a small image from the local Node binary and removes it afterwards.

`hobo up` reports `Preparing`, `Starting`, `Checking` and `Ready` on standard
error. It reports `Ready` only after every service is healthy, the endpoint
answers and the lease is recorded. The worker of a Bindle without approved
containers lets the system assign its loopback port when it binds, so no other
process can take the port first. If a service is unhealthy, stops or times
out, the error names it, the started containers are removed and the volumes
stay. Run `hobo up` again to retry. Interrupting a start removes its
containers the same way. If the worker is killed before it can clean up, the
next `hobo up` finds the same project, replaces containers that cannot resume
and continues with the same volumes. `hobo down` also removes containers left
by a killed worker, including those from an earlier approval. It fails if it
cannot confirm that they are gone.

Before it resumes containers, reports `Ready` or reuses a lease, HoBo compares
what Docker is running with the approved plan. It checks networks, mounts,
published ports, capabilities, privileged access, host namespaces, the
container user and container protections. It also checks for outside containers
that join an approved network or namespace or use the same volumes. Each
container runs in a private cgroup namespace. If anything differs, the
deployment is quarantined. `hobo up` names the service, network or volume and
refuses to continue with `HOBO_LOCAL_CONTAINERS_QUARANTINED`, `hobo status`
reports the same difference and commands, and HoBo starts, replaces and removes nothing. The
containers keep their current state until you act. A difference that appears
during a new start fails that start, which removes its containers as described
above. Run the printed recovery commands in order. They end with `hobo up`, and
they first remove a replaced container, disconnect or stop an outside container, or
remove a changed network or volume when one is the cause. HoBo removes a
volume itself only when it ends a trial that created it. If the difference is only an extra network connection,
disconnecting it also clears the quarantine. Only
the account that owns the approval can start or stop the deployment.
For any other account, `hobo down` changes nothing and answers as if nothing
were deployed. If file permissions stop that account from reading the
deployment, `hobo status`, `hobo up`, `hobo claim` and `hobo down` return
`HOBO_LOCAL_DEPLOYMENT_ACCESS_DENIED`. HoBo keeps the project's `.hobo` folder
open only to the account that deployed, and closes the folder of an earlier
installation the next time that account runs one of these commands. An account
that can already open the project folder can still see that a deployment exists.

`hobo status` asks the local worker, which checks the containers. Besides
running and stopped, it can report `quarantined`, `unhealthy` when the services
are paused, stopped or not ready, and `unsupervised` when the worker is gone but
containers still run, for example after a restart of the computer. It then
fails with the command to run next.

#### Trying a container Bindle for a limited time

Add `trialSeconds` (60 to 604800) to the approval to run the Bindle as a trial.
Setting it is your consent to delete the containers, networks and volumes of
this deployment when the time is up. `hobo up` records the trial before it
starts anything, and first prints when it ends and what is deleted. `hobo claim
status` shows the time left. Repeating `hobo up` or restarting the
machine does not extend it.

- **Keep it:** run `hobo claim finalize trial` in the project folder before the
  end. The address, containers and data stay as they are. HoBo first checks that
  the approval is yours and that Docker still has every approved volume of this
  trial. A session with `HOBO_AGENT_ID` set cannot keep a trial.
- **Let it end:** access stops at the deadline, and the deployment's worker then
  deletes everything with this trial's `io.hobo.trial` label. If the worker was
  stopped or killed first, the next `hobo up` in the folder does it before it
  checks the approval or credentials. A running `hobo serve control` also does
  it, usually within a minute, and logs the result. `hobo claim status trial`
  shows the cleanup. An interrupted or failed cleanup can be retried after 15 minutes.
  Without a readable approval file, HoBo removes the containers but keeps the
  volumes and reports the cleanup as failed, because one may be adopted.

HoBo refuses a trial when the project already has containers, networks or
volumes, when an image stores data in a volume that the Compose file does not
name, when a service can use the Docker socket, when the approval adopts an
existing volume, or when `--home` names another home. Adopted volumes are never
deleted. It also refuses to start when
`trialSeconds` was removed or changed during a trial: keep the trial first, or
restore the value. An ended trial cannot be started again in the same folder. Owner
store entries that HoBo generated for the deployment are kept. HoBo charges
nothing during or after the trial. It does not know what the machine costs.

The bounded authorization model projects to the following flow. It omits 64
internal steps and does not cover execution after placement.

```mermaid
stateDiagram-v2
  s0: Work awaits local-host authorization
  s1: Local requirements approved
  s2: Nonlocal runtime refused
  s3: Changed requirements refused
  s4: Local-process placement resolved
  [*] --> s0
  s0 --> s2: refuse nonlocal or changed requirements
  s0 --> s3: refuse nonlocal or changed requirements
  s0 --> s1: approve current local requirements
  s1 --> s3: refuse changed requirements
  s1 --> s4: return the approved placement
```

Explicit `--mode` is honored by Yard desired-state delivery. Remote broker
placement and the embedded broker fallback reject that flag before placement,
because those paths do not yet implement incremental or complete pruning.

`test/self-hosted-broker.test.ts` runs local placement with remote
discovery/client factories unavailable. `test/persistent-local-deployment.test.ts`
executes the product binary in separate processes: `up` returns a reachable app,
unchanged `up` reuses the running lease, changed source or build artifacts replace
the worker, and `down` closes it. Local anonymous and
temporary launches have an expiry timer (one hour by default). Host toolchains
may need to be installed or downloaded separately. Anonymous/temporary flags
alone do not select a hosted broker; without an explicitly configured network
broker, the command remains local.
Local deployment operations use an OS-released SQLite lock, so an interrupted
or killed CLI cannot leave a permanent lock that blocks subsequent launches.
An application probe returning a server error rejects deployment and closes
the worker before a receipt or control token is persisted.
`up` hands the worker its control token on an inherited pipe (file descriptor
3), written once and closed by both sides; the token is never in the worker's
environment, so nothing the worker starts inherits it.
Auth.md credential lifecycle operations serialize local reads, remote key
changes, and persistence under the same kind of lock; simultaneous rotations or
deployment associations cannot overwrite newer credential state.
Cloud-provider deployment still requires the selected provider's API, but it
does not imply a hosted HoBo broker or relay requirement.

`test/command-inventory.test.ts` checks every canonical command is wired and
offers offline help. Command-specific tests exercise successful operations and
refusals; help alone does not establish deployment readiness.

`test/agent-plugin-bundle.test.ts` imports `scripts/agent/check-plugin.ts`, so
this package keeps `@hobo/agent-skills` in `devDependencies` for Vitest module
resolution when the agent-plugin scan helpers run from `@hobo/cli` tests.

Tests reach repository files outside this package through `repoPath` and
`repoRoot` from `@hobo/repo-root`, never by counting `..` from the test file, and
run cue through its `cueBinary()`, which checks for the pinned cue v0.18.0 and
fails with the remedy when it is missing. `@hobo/repo-root` is listed once in
`devDependencies`.

Remote placement and claim endpoints must remain on the selected broker's
origin and contain no URL credentials (`HOBO_BROKER_ENDPOINT_UNSAFE`). Anonymous
session discovery may use a separate HTTPS host, but placement credentials and
claim tokens cannot be forwarded there. Session, placement, and claim POSTs
refuse redirects. `test/broker-remote-*.test.ts` pins this HTTP boundary.
Cloudflare/Vercel credentials select exact-resource resolvers unless an explicit
Pulumi adapter or live Pulumi setting takes precedence.

`identity agent discover|register|status|claim|poll|token|rotate|revoke [--home <path>]` exposes
`@hobo/identity-auth-md` in the composed CLI. An explicitly selected broker can advertise
its protected resource through `resourceMetadataUrl`; a matching registration
then authenticates placement by exchanging its identity assertion through the
authorization server's jwt-bearer grant. `identity agent claim <resource> <ref> <email>`
starts the spec's claim ceremony and prints the claim URL and user code;
`poll` redeems the claim token at the token endpoint. Human login,
agent-principal claim, and infrastructure claim remain independent.
Infrastructure claim gates further agent management on a fresh access token;
revocation revokes the current access token and refuses further token exchange
and placement. Credentials stay in owner-only local files.
`test/auth-md-https.test.ts` drives the complete flow over HTTPS against a server
that answers from the `@hobo/identity-auth-md` pact, including scope refusals,
rotation and revocation.
It checks the CLI state records with the pinned cue from `cueBinary()` in `@hobo/repo-root`.
See [auth.md CLI configuration](../../packages/internal/identity/auth-md/README.md#cli-integration).

Pending one-time actions are sealed under `<HoBo home>/claims/actions`, one file
each. An id made only of letters, digits, `.`, `_` and `-` (at most 128
characters, starting with a letter or digit) names its own file. Any other id,
such as Netlify's `<deployment>#claim-url`, is stored under the SHA-256 of the id,
so no id can share another's file or reach outside that directory.

A trial ends at the earlier of its lease's `claimBy` and `expiresAt`. Every local
`hobo claim` command applies a due expiry first, so a late `open`, `finalize` or
`hobo claim <account>` is refused with `CLAIM_EXPIRED` and the provider is not
asked. `hobo claim status` then reports `access: "denied"` and lists the
resources requested for cleanup under the lease's cleanup policy. Resources the
owner verified are never listed. `hobo claim finalize` reads the clock again
after the provider answers, and a retry reuses ownership it already recorded.
Before the deadline `hobo claim <account>` is refused with `CLAIM_NOT_VERIFIED`
until every item is verified, because naming an account does not transfer the
resources. `hobo claim status` shows when the trial ends as `trialEndsAt`, and
names resources that nobody claimed even when every claim item is complete.
`hobo ci secret-store provision` refuses an ended trial before it creates
anything. An ended trial cannot be reopened in the same project.
The expiry and one `claim.GuestLeaseCleanupRequested` event for each unowned
resource are appended together, so a retry, a restart or a second process adds
none. A request is not evidence that a provider removed anything.

`hobo serve control` checks every trial in `HOBO_HOME` when it starts and then
one minute after each check ends, so a trial expires without anyone running a
claim command. With `--home` set to another directory it checks no trials, and
`--once` checks none either. For each resource requested for cleanup it does one
of the following and logs the result:

- With the `delete` policy it asks the provider's remover, which must confirm
  that the resource is unclaimed before it deletes it. A failure is retried
  after 15 minutes. Two processes never try the same resource at once.
- A resource the provider reports as claimed is recorded as claimed and left
  alone.
- One the provider does not find is recorded as not found, because it may have
  been deleted or moved by its owner.
- A resource linked to one its owner kept is held, not deleted, and so is one
  whose user is not confirmed as removed. An app that was kept never loses its
  database this way. Finish the transfer or remove the resource at the provider.
- With any other policy, or for a provider without a remover, it leaves the
  resource and says so. The shipped CLI has one remover, for local
  container trials. An owner may have
  claimed such a resource without running `hobo claim finalize`, so an operator
  confirms at the provider that nobody claimed it before removing it there.

Each check reads the whole event journal, one page at a time, and expires every
due trial first. It then handles up to eight trials at
once, starting at a different one each time, and starts no new cleanup after a
minute, so a slow provider does not hold up expiry. The rest wait for the next check.

`hobo claim status` shows the result for each resource. A host that composes the
CLI passes removers as `trialResourceRemovers`. If its runtime keeps trials in
its own store, it also sets `hostOwnsTrialStore`, so they are checked whatever
`--home` is. Such a host cannot start a local container trial, because the local
worker that ends it reads only the default home.
The request records are `GuestLeaseCleanupRequestRecord` in `@hobo/claims`;
`test/claim-expiry.test.ts` and `test/trial-sweep.test.ts` run the cases on a
frozen clock.

Local launch, receipt, and lifecycle event payloads have executable
Protobuf/CUE contracts in `data-models/composition.*`. Credential material stays
in separate owner-only files; receipts and lifecycle facts contain references.
Live provider acceptance requires a reachable target and that provider's
credentials when applicable.

## Review an existing app before importing

Run `hobo import inspect --cwd ./checkout` to review an ordinary application
checkout. It lists the app as one web or worker service, setting names from
`.env.example`, `.env.sample` or `.env.template`, cron paths from
`vercel.json`, and `VOLUME` paths when the app builds from a Dockerfile. A
`railway.json` or `railway.toml`, and any other setting in `vercel.json`, is
blocked as `platform-settings/` until you recreate it at the destination. An
app built on a database image, or a database image given as `image=`, is
listed as a database. A Dockerfile without
`EXPOSE` needs `port=<port>`, or your confirmation that it is a worker. The
review runs no package script, build or container. Setting values are never shown.
If the checkout has a Compose file, the review asks for its JSON export.
An app with a `hobo.bindle.json` needs no import and gets a source review.

For a local Compose service export, use
`hobo import inspect --cwd ./checkout file=compose-export.json --json`.
Create it with
`docker compose --profile '*' config --no-interpolate --no-path-resolution --format json`, which
includes services behind a profile, leaves variables as names and keeps relative paths. The review
shows each service, volume, hostname, network, config and secret reference
once. Common Postgres, MySQL, MariaDB, Percona, MongoDB, Redis and Valkey
images, and others such as ClickHouse, Cassandra and Elasticsearch, are
recognized by repository name, with any registry, tag or digest. Any
other prebuilt image that writes to a volume is marked `move-separately`, so
check with its owner whether it is a database before recreating it. A service labeled `hobo.schedule` is a scheduled job. Hostnames come from `hostname` and
from Traefik `Host` rules or Caddy addresses in `labels` or `deploy.labels`.

Every entry is marked `adopt`, `recreate`, `move-separately` or `unsupported`.
`plan.blockers` lists what to resolve before apply. Each blocker has an `id`
and an `instruction`. Blockers include missing `depends_on` services,
undeclared or external volumes, secrets, configs and networks, and variables
such as `${TAG}` that have no value or default. Variables are listed by name.
A service with an `env_file` is also blocked because the export omits its
settings. A bind mount that a service can write to is listed as `host-folder/`,
and its data must be copied separately. So is storage named by a variable, such
as `${UPLOAD_LOCATION}/photos`. A path that a service only reads, such as a
certificate or shared media, is listed as `host-file/`. Compose drops build arguments without a value, so check those by
hand. The command exits with code 0 once the review is complete, even when
`plan.blockers` is not empty.

For an app that runs on Coolify or Dokploy, add `source=coolify` or
`source=dokploy`. Without it, the review recognizes either platform from its
labels, network, server folders or reserved variable names. Use
`source=compose` if it guesses wrong. Names that only suggest a platform, such
as `SERVICE_PASSWORD_DB` without a value or `{{team.REGION}}`, are blocked until
you state the source. A file with marks of both platforms is
blocked until you state the source.

The review blocks what only the platform supplies: its proxy network, host
folders, shared variables, values and addresses that Coolify generates, and
labels it does not recognize. It also blocks a Traefik rule or Caddy snippet
kept in a file on the source proxy.

Compose cannot export the Coolify keys `is_directory`, `content` and
`exclude_from_hc`. Remove them from a copy of the file first and list the
folders they create.

### What the assessment contains

This is an assessment of an export. It is not a connected, automated migration.
HoBo does not sign in to the source, copy data or change a route.

| Field | Meaning |
| --- | --- |
| `plan.blockers` | What to resolve before apply. |
| `plan.dependencyOrder` | Each resource once, with the resources it comes `after`. |
| `plan.steps` | The steps for this source: Railway, Vercel, Compose, Coolify, Dokploy or a checkout. |
| `plan.downtimeAssumptions` | What pauses and why, including the services declared to depend on the data being moved. |
| `plan.dataTransfer`, `plan.dnsOwner`, `plan.abort` | Who moves the data, whether the DNS owner is confirmed and when to stop. |

`dataSize` and `downtime` stay `unknown` until you measure them in a rehearsal.
A dependency loop is refused with `HOBO_IMPORT_DEPENDENCY_CYCLE`, and the
message names the loop. Remove a dependency that is not needed at startup from
a copy of the export.

Prepare a verified backup and restore before moving state. Keep ownership and
traffic at the source until the destination passes health checks. The preview
does not apply changes.

### Railway and Vercel inventories

For a sanitized Railway project inventory or Vercel deployment inventory,
supply `file=<path> source=railway` or `file=<path> source=vercel`. Normalize
the inventory to a JSON object with a matching `source`, a nonempty
`services` name list, and optional name lists for `volumes`, `databases`,
`environmentNames`, `domains` and `functions`. Include only reviewed
resource names. Keep secrets and sealed configuration out of the file.
For Vercel, list external data stores and functions separately from the app.

Two optional fields say how resources relate. Each key is a `service/`,
`database/` or `function/` ID. `mounts` lists volume names, and `dependencies`
lists the IDs that must be ready first:

```json
{
  "source": "railway",
  "services": ["web"],
  "databases": ["postgres"],
  "volumes": ["store"],
  "environmentNames": ["SESSION_KEY"],
  "domains": ["app.example.com"],
  "mounts": { "database/postgres": ["store"] },
  "dependencies": { "service/web": ["database/postgres"] }
}
```

On Railway, take mounts from `railway volume list --json` and dependencies from
reference variables such as `${{Postgres.DATABASE_URL}}`. On Vercel, take
dependencies from service bindings in `vercel.json` and confirm by hand which
service uses each database. Those commands can print private values, so copy
only names. A mount without a matching volume and a dependency that the
inventory does not list are blocked.

Review the named plan and resolve its blockers before any cutover. The
assessment reads a local inventory. The source account, data transfer and
route changes remain owner-managed.

## Organization catalogs

`hobo plan` and `hobo up` for a cloud target, `hobo ci up` and CD promotions read the organization catalogs that `hobo serve console` keeps in the same HoBo home. A provider that the organization does not allow is refused before anything changes, with the owner's reason. A home without organizations is not governed.

- A CD Camp routed to a Yard is judged by the Yard's provider, and by `hobo-application`, which delivers the application.
- CD reads the organizations of its own tenant. Set `HOBO_TENANT` to the tenant that the console configuration gives your people. With another tenant, CD applies no catalog.
- For a project that no organization holds, the catalog applies only if the signed-in account has the same ID as the organization member. An anonymous or temporary deployment plans as the fixture account.
- Without a cloud target or remote broker, `hobo plan` and `hobo up` use only your own computer, so no catalog applies. With a remote broker, `hobo plan` reads the catalog but `hobo up` does not.
- A refused promotion stays refused after an owner changes the catalog. Promote again with a new key: `hobo cd promote <build> --camp <camp> --idempotency-key <key>`.
- A refused `hobo ci up` stays refused for its commit. Deliver a new commit.
- Approving a private provider lets plans select it. Deploying to it also needs an installed implementation. A manifest alone cannot provision anything.

## Capability reviews

Wherever an [organization catalog](#organization-catalogs) applies, the organization's reviews apply too. Both must allow a provider.

- A provider added with `hobo add` or `hobo registry add` is refused until the organization approves exactly the installed version. Installing a changed manifest needs a new review. The refusal names the version and, after a decision, the owner's reason.
- The providers that HoBo sets up itself, `@hobo/cloud-cloudflare` and `local`, need no review. The catalog decides about them.
- HoBo CD and Yards know a provider only by its ID. They refuse one that an owner refused in every version decided on.
- Nobody can approve their own request, so an organization needs a second owner to use an added provider.
- If the reviews cannot be read, planning stops. `hobo down` does not read them, so a running deployment can still be removed.

The limits listed for catalogs hold here too: with a remote broker, `hobo up` reads neither.

## Deployment and build execution

Without a selected live cloud backend, product `up` hosts the source Bindle in
a persistent self-hosted worker using the existing local Yard serving engine.
The CLI returns only after a real HTTP readiness probe. Authenticated loopback
control verifies lease and process identity for reuse and shutdown. Temporary
expiry closes the server and records teardown. No broker or relay account is
needed. `hobo dev --serve` remains the foreground development loop.
Both paths pass a Bindle’s 204, 205 and 304 responses through without a body,
keep each `Set-Cookie` header separate and carry binary bodies unchanged. This
holds on the `local`, `cloud-native` and `wasm` component hosts.

Every plain-HTTP loopback listener the CLI opens (served Bindles, the worker
control port, the CD listener, fleet pairing and the GitHub App callback)
answers through `guardLoopbackRequests` from `@hobo/core/loopback`. A request
whose `Host` is not a loopback name on the listener's port gets 421, and a
foreign `Origin` gets 403. The GitHub App callback also accepts its tunnel's
public origin.

Run `hobo dev --devenv --devenv-profile backend` to enter the project's
`devenv.nix` shell with the declared `backend` profile before starting the
local loop. Omit the profile to use the base shell. The profile reaches
devenv bound as `--profile=<name>`, so a name that starts with `-` stays the
profile. This opt-in requires the `devenv` executable on `PATH`. Plain `hobo dev` and `--no-devenv` require
no Nix installation. The local Yard still runs the project and reports its
existing service fidelity.

Explicit cloud configuration selects the existing live IaC providers.
`createDefaultYardRuntime` also remains available for explicitly injected
deterministic library fixtures; product `up` does not treat its in-memory backend
as a live deployment. IaC selection lives in `src/platform/compose.ts`:

| Path | When |
|---|---|
| Persistent local Yard worker | Product default with a loadable source Bindle |
| In-memory Pulumi stand-in | Explicitly injected library/test runtime |
| Real Pulumi Automation/CLI | `HOBO_PULUMI_LIVE=1` (engine- and credential-gated); programs and `file://` state go in `HOBO_PULUMI_WORKDIR`, which is kept and encrypted under a passphrase the owner provisions once in the secret store as `HOBO_PULUMI_STATE_PASSPHRASE` (`src/owner-keys.ts` reads it into the process's trusted vault; a missing key is refused because the store has no atomic create). If the workspace already has state, provision its original passphrase. `PULUMI_CONFIG_PASSPHRASE` in the environment is not read. Without a retained workspace, a disposable `hobo-pulumi-live-*` directory is removed when the process ends (one `hobo:` line on stderr names it) |
| Direct-HTTP Cloudflare resolver plane | A brokered or explicitly injected `CLOUDFLARE_API_TOKEN` plus `CLOUDFLARE_ACCOUNT_ID`; production hosting configuration required |
| Direct-HTTP Vercel resolver plane | A brokered or explicitly injected `VERCEL_TOKEN` (and `VERCEL_TEAM_ID`, or `VERCEL_ORG_ID`, for a project in a team); production hosting configuration required |

Whichever lane runs, a placement on a secret store (`hobo add infisical |
bitwarden | 1password`, port `secretRef`) is executed by
`withSecretRefExecution` (`src/secret-ref-executor.ts`): it opens the owner's
store without a page (found through the locator in the owner's HoBo settings), refuses a store
that did not open (`HOBO_SECRET_REF_STORE_UNAVAILABLE`) or is not the one the
plan chose (`HOBO_SECRET_REF_STORE_MISMATCH`), and returns the reference the
workload reads at run time; nothing is provisioned, and destroy leaves the
store's entries alone. The placement's outputs name the provider junctions
needed between the store's Yard and its readers (`secretRefJunctions`). These
declarations do not provision or verify connectivity or workload credentials.
The binary reads the locator from the project selected by `--cwd`. Embedding
hosts must pass an absolute `projectDir` to `createDefaultYardRuntime` (or
provide a store opener when selecting an IaC provider); without one, secret
references refuse rather than reading a different project's locator.

The composed `hobo` never takes a real deploy token from its own process
environment: `deployEnvironment()` in `src/platform/compose.ts` drops a
`VERCEL_TOKEN` or `CLOUDFLARE_API_TOKEN` that is not an OpenSesame `osr_`
surrogate before IaC selection, so a token exported in a shell (and visible to
every child process) selects nothing and the run falls back to the local Yard.
The resolver plane receives a surrogate (the OpenSesame relaunch below) or a
credential explicitly supplied by an embedding host. For relay delivery,
`hobo ci up` passes the owner's store credential in the run's trusted vault.

When a CI or CD identity or session is missing or unverified, run the relevant
`hobo ci up --hand-off` or `hobo cd up --hand-off` setup ceremony. Use both when
the deployment needs both families. A CI connection check does not establish
that the CD connection is ready. Remote agents follow the
[HoBo deployment skill](../../.agents/skills/hobo-deploy/SKILL.md): before
opening a form, verify that its owner settings remain private; otherwise report
the missing capability instead of collecting identifiers or values in chat.
The transcript audit flags known private fields in nested owner-tool inputs and
results, including API keys and numeric identifiers, without printing their values.

`hobo cd up` creates a missing CD journal member only after claiming it in the
owner store, so two concurrent runs create one Neon database. The claim keeps
what Neon returned to identify that database, so a later run finds it again. Infisical,
Bitwarden Secrets Manager, a Bitwarden vault and 1Password all offer the claim.
A store without it refuses with `HOBO_CD_JOURNAL_CLAIM_UNAVAILABLE`.

An unclaimed journal database expires after 72 hours. When `hobo cd up` creates one, its
result gives the time and the claim commands. `hobo cd journal claim <member>`
puts a claim link in your secret store and prints the entry's name, not the link. The
link works for 15 minutes. If HoBo has no saved sign-in for your store, run the command
in a terminal: it asks you to sign in and signs out when the link is saved. Like every
`hobo cd` command, the installed `hobo` needs a HoBo session first. [`apps/cd`](../cd/README.md) gives the steps to follow after
you open it.

For a hosted Vercel release interrupted after submission, resume observation
of the original operation. HoBo checks the saved job identity, current production
revision and all approved aliases before clearing its project lock. A conflicting
job, a changed alias or an offline project keeps the release on hold.

For the HoBo.CD Vercel service, stage the production deployment upstream
without assigning domains. Supply its immutable identity and the current
production deployment to `hobo cd up` using the flags below.

```text
hobo cd up --staged-team team_ID --staged-project prj_ID --staged-deployment dpl_ID --staged-sha SHA --from dpl_PREVIOUS
```

Use the full lowercase commit SHA and `--from none` only for an empty
production target. The upstream build must bundle the owner-authorized CD
store binding. Its Vercel metadata must include `hoboSha` (the SHA),
`hoboBuild` (`hobo-cd-` followed by the SHA), and `hoboCdBindingSha256`
(the lowercase SHA-256 hex digest of the exact UTF-8 binding text).
For the direct owner's MCP setup call, start with `up --hand-off` and
supply the same five pairs in the same call. An agent with delegated
release access cannot use this setup flow.
Keep the binding itself private. CD checks these values, project, team,
readiness and predecessor before promotion, then verifies production by ID.
It never creates the project or runs a build. A preview returns
`BUILD_REQUIRED`. For recovery, select the previous verified production
deployment with its own metadata and supply the current ID as `--from`.
Resolve `UNKNOWN_OUTCOME` against the production pointer and original
operation before issuing any other change.

Changing the selection invalidates the old session and prevents an earlier
sign-in from restoring it after the change.
An MCP server seals that kept sign-in in the same private state directory as
the owner write guard. The next server restores it into the project vault. A
successful sign-in replaces the sealed copy. Invalidating the session or
changing the selection removes it. The sealing key stays in that directory
and is not written to logs.

The MCP owner session records an opaque write-ahead marker under the owner's
private state directory before changing a secret store. A lost response or a
server crash before the write callback returns leaves the scope blocked;
restarting HoBo or waiting does not establish whether the provider can still
apply the request. The marker contains
no store coordinates or credentials. Current owner-store adapters cannot prove
that an interrupted request has reached a terminal state, so HoBo cannot yet
clear such a marker automatically. A verified provider operation receipt tied
to the original request is required for safe recovery.

A pending store change returns `receipt-missing` from the MCP store picker
with action `reconcile-store-operation`. The owner flow reports
`HOBO_OWNER_STORE_RECEIPT_MISSING`. A read of the saved sign-in can check
the guard up to three times while the original writer finishes. HoBo keeps
the saved selection, withholds access and skips device approval while the
outcome remains uncertain. Never delete the marker or use another sign-in
to clear it. Older markers alone cannot establish what the provider saved.

### Deliver when the original receipt is unavailable

A managed owner service can still deliver through independent connections.
This leaves the original request and saved sign-in untouched. A second
login to the same profile cannot supply this evidence.

The optional sixth argument to `startOwnerService` is a
`RecoveryProviders` host. Register a separate, already authorized
Bitwarden reader, the installation check for the HoBo GitHub App and a
Vercel deployment or credential adapter. Use `registeredProviders` to
scope discovery to the canonical relay directory, Yard repository,
Vercel project and each environment. Its ordinary fifth-argument
registry does not authorize recovery.

The trusted host implements `isIsolated(plan, session, signal)`. It must
verify the session against its live registry and establish that none of
the approved connections depend on the held profile or inputs the
interrupted write could change. A different label or a new session
identifier alone proves neither. Return false on uncertainty. Bindings
must honor cancellation. The reader must serve the configured Bitwarden
projection and support workload grants without writing vault entries.

After bounded receipt checks, `pair` offers independent delivery for
the reviewed revision. The owner approves each connection separately
for preview and production. HoBo checks the account and project on each
use. A repaired reader can be approved again before preview dispatch.
Production requires the reader, binding, repository and build that qualified
preview. GitHub and Vercel access may be selected anew for the same target.
A refused preflight offers correction. An uncertain deployment requires
reconciliation and is never automatically replayed. Without the independent
host, the original receipt error remains in effect.

To verify authenticated MCP after recovery, the trusted host can include
`monitoring` on `RecoveryProviders`. Supply the independent Bitwarden
reader’s `sessions`, the approved relay `accountId` and the verified GitHub
`installationId`. Keep that registration stable throughout the review.
HoBo includes the production origin and read-only check in the approval.
The reader must match the approved store session, binding, project and
repository. Its relay account must have only `policy:read` for monitoring.
Keep the account token in the owner store and out of the runtime projection.

After both targets promote the same build, HoBo checks the serving commit,
MCP status, events and cursor resume. **Recheck MCP** repeats verification
without dispatching another deployment. A different reader or lost isolation
ends the check. An unregistered monitor leaves authenticated access explicitly
unverified. Neither path resolves the old receipt or enrolls a fresh host.

### Deliver through independent connections on a new owner host

On a new Vercel host, pass the independent `RecoveryProviders` registry
as the sixth argument to `startOwnerService`. Call `pairIndependent` on
the returned service with the approved revision and private pairing
options. This is an explicit host API. Neither `pair` nor `connectAndPair`
switches to this mode when access is unavailable or refused.

The host must have an empty private grant directory, an unchanged initial
store selection, no prior store operations, no configured store and no
saved or active owner session. Do not pass a Bitwarden key. HoBo checks
that the host stays empty throughout delivery. The separate reader must
already be authorized for the relay and retain its own workload grants.
The owner reviews the revision and approves the independent connections
for each target. Only the build that qualified preview can reach production.
This leaves the new host unenrolled and any earlier store operation on
another host untouched.

### Verify Bitwarden writes and retry refused changes

If Bitwarden explicitly refuses a relay create or update before changing
the entry, HoBo keeps the sign-in available for correction. A refusal while
reading back an accepted write still requires the original receipt.

HoBo confirms each relay setup write against both its Bitwarden revision
and its exact value. If an entry is temporarily missing or still shows both
the previous revision and the previous value after rotation, HoBo retries
the read up to three times in total without repeating the write. A confirmed
write stays confirmed if a later batch check fails. A concurrent create that
returns an existing entry must also match the requested value. In either
case, a failed final check stops setup and keeps the sign-in available for
a recheck. An unconfirmed write still requires its original receipt.

If Vercel refuses a saved credential, **Recheck saved access** reads it
again from the connected store and checks the same project. Use this after
restoring permissions. It requests no device code and makes no vault change.
Choose **Start device approval** only to authorize a replacement.

If a team or project lookup fails after approval, **Recheck and save**
uses the same approval while the dialog remains open. HoBo verifies the
store entry, write permission, team and project again before saving.
If the approval no longer works, **Back to access options** sets it aside
and checks the store again without requesting another code.
A missing receipt still puts the operation on hold.

If Bitwarden explicitly refuses to save Vercel access, correct the write
permissions and choose **Recheck and save**. HoBo keeps the current approval
and checks that the entry is unchanged, the store allows the write and
the approval still covers the original Vercel team and project. Only then
does HoBo send another save request.

If the writer completed and only the reply to the Vercel setup flow was
lost, **Recheck saved access** compares the approved value with the entry
in the same store and verifies access to the target project. This step can
repeat without another device grant or store write. Cancel leaves setup
without deploying.
Changing the owner selection rotates an opaque local scope generation. Another
server using the same scope discards its cached selection and credentials when
it detects the change, and a stale write is refused before dispatch. A new
server session asks for a fresh private choice instead of restoring an older
saved store after a selection change. The project directory must exist and
resolve to the same canonical path before and after a protected operation. A
detected change to a project symlink invalidates the owner session and requires
a fresh choice.
The same scoped state records a monotonic revision for owner-store setting
changes and protected secret writes. A release handle can detect a change even
if the previous value is restored; the active setup session can continue its
own writes.
Read-only preparation takes a clear snapshot of the selection and revisions
without holding a write marker. Before an effect starts, HoBo compares that
snapshot and records the write in one transaction. A canceled or crashed
reader cannot dispatch later after another scoped operation has started.
All HoBo processes sharing this scope must use the same guard protocol. Stop
older owner servers before upgrading; versions that do not maintain these
revisions cannot participate in this protection.
An owner-session proof revision detects changes by revision-aware writers, but
does not establish that an unguarded writer is absent. Reusing owner approval
requires an independently verified exclusive protocol authority; otherwise a
protected operation needs fresh owner authorization.

This guard coordinates only processes using the same persistent state directory
and the same canonical project path and CI or CD family. Two checkouts or hosts
can select the same store without sharing this guard; it is not a global store
or production fence. Shared mutations need a shared atomic coordinator or
provider-enforced idempotency.
After a write callback returns successfully, the marker is removed. A crash
before the caller records that success can still cause a completed operation to
be retried; preventing that requires a durable operation key and receipt.
That limitation includes one-time Infisical and Bitwarden bootstrap tokens:
the current flow has no verified owner-only durable receipt for their values.
The directory is under `XDG_STATE_HOME` or `~/.local/state`, independent of
`HOBO_HOME`. The filesystem and platform must honor SQLite locking and
durable file synchronization, directory synchronization for the entire state
directory ancestry, and no-follow file opens.
Network and virtual filesystems can violate these requirements even when a sync
call succeeds; use a local filesystem whose SQLite locking and sync semantics
are verified. The guard trusts the current user and the filesystem root owner.
Windows runtimes without these primitives cannot perform protected writes or
change the owner selection; read-only use of an existing selection remains
available. When the durable state becomes available again, the owner session
must be refreshed before a protected write.
Removing or rolling back the state directory also removes this protection;
do not delete a marker to force a retry.

Vercel source preparation builds a file manifest from a pinned commit without
contacting the provider or deploying. The [CD guide](./CD.md#delivery-as-code)
describes archive fallback, the synthetic emulator's aggregate limit, and the
authorization still required before production dispatch.

A Vercel request that is refused throws a `VercelApiError` carrying
Vercel's status, `error.code` and `error.message`. A response body can echo the
request, and the executor keeps an error's message, so the error's `message` and
`apiMessage` have the token, and anything bearer- or credential-shaped, replaced
by `[redacted]`, and each is cut at 500 characters (a `…` marks the cut). The
token is looked for as sent; in base64, alone, as a Basic header's `:token`, and
as the part of a longer base64 value (such as `Bearer token`'s) that depends on
the token alone; as the base64 of its base64; and as the base64 of its
percent-encoding (`%XX`, either case). In each of those, every character may be
written as itself (a `/` also as JSON's `\/`), as a JSON escape `\uXXXX` (hex
in either case, after one backslash or more, as in JSON inside a JSON string),
percent-encoded byte by byte as `%XX` or, encoded twice, as `%25XX` (either
case), or as an HTML numeric reference, `&#xNN;` or `&#NN;` (either case, any
number of leading zeros, the `;` optional). A run of whitespace (a newline,
`\r\n`, spaces, tabs), control characters (NUL, ESC, DEL, NEL), format
characters (a soft hyphen, a zero-width space or joiner, a word joiner) or any
other default-ignorable code point (a variation selector, a combining grapheme
joiner, a Hangul filler), which a message shows as spaces or not at all, may
sit anywhere in it, inside an encoding too. A JSON body is also parsed and its strings, keys included,
searched before it is written back out; any other body, or one too deep to
write back out, is searched as text. The token is looked for again after the
rest of the redaction has run, so nothing it does brings the token back. The
error's `code` is kept only when it is a short identifier (letters, digits, `_`, `.` and `-`, at
most 64 characters, and nothing the redaction would change), and is otherwise
undefined. A request that gets no answer to read (the transport throws or
rejects, or a 2xx body cannot be read) is a `VercelTransportError`: its
`message` names the call and says what was thrown, down its `cause` chain and
into an `AggregateError`'s `errors` (eight parts at most), redacted and cut the
same way, and it keeps nothing of what was thrown, so it has no `cause`. A 2xx
body that is not JSON is named by a fixed reason, `response body was not JSON`,
and nothing of the body is quoted (a runtime's JSON error quotes its start, cut
short). A token that holds whitespace, or a control, format or other default-ignorable
character (CR, LF and NUL among them), is refused when the client is made,
before any request, by an error that does not quote it.

Set `teamId` (`createVercelClient({ token, teamId })`) for a project that lives
in a team: without it a request is in the token's own scope, and Vercel answers
"Project not found" for a project that lives only in another scope. `selectIacProvider`, and
so `hobo up`'s Vercel resolver plane, reads it from `VERCEL_TEAM_ID`, beside
`VERCEL_TOKEN`, else from `VERCEL_ORG_ID`, the Vercel CLI's name for
it, when that is a team id. The CLI writes a personal account's id
there too, and the Vercel CLI treats an `orgId` that starts with `team_` as a
team and any other as the user (its `getOrgById`, in
`packages/cli/src/util/projects/get-org-by-id.ts` of vercel/vercel); so does
this, and a `VERCEL_ORG_ID` that does not start with `team_` is taken as no
team. A bare `team_`, with nothing after it, names neither, and is refused
before anything is sent, with an error that names `VERCEL_ORG_ID`. So is a
`VERCEL_TEAM_ID` that is not a canonical `team_…` id — a slug or a name: the
resolvers compare it with the canonical `accountId` Vercel returns, so a slug
would read as a different team on every later read, after a create succeeded. `createVercelClient` takes a team
id trimmed, and takes an empty or blank one as none: with none, the deploy and
any create are in the token's own scope. The resolver plane's project lookups
and creates carry that `teamId`. A run whose credentials
come from OpenSesame (`HOBO_MCP_HANDSHAKE=opensesame`) keeps them too: the
relaunched `hobo` starts from `@hobo/secrets-opensesame`'s allowlisted
environment, and `VERCEL_TEAM_ID` and `VERCEL_ORG_ID`, team or account ids and
not credentials, are on that allowlist.

**Non-secret project configuration.** `createVercelClient().setProjectEnv`
sets a name-to-value map on a project for one environment: one
`GET /v10/projects/{project}/env`, then a `POST` to the same path
(`{ key, value, type: "plain", target: [environment] }`) for each name that
environment lacks, and a `PATCH /v9/projects/{project}/env/{id}`
(`{ value }`) for each plain variable of that environment alone whose value
differs. A name already as asked is left alone, so a second run sends only the
read. It never asks Vercel to decrypt a value. Refused with a
`VercelEnvRefusal`, before any write: a variable the project already holds
encrypted or sensitive (the operator's), one shared with another environment
under a different value, and a listing that runs past one page.

Secrets are refused by name. The policy screens every name and value before the
first request: `isForbiddenSecretEnvKey` from `@hobo/bindles`, a storage
integration's names (`DATABASE_*`, `POSTGRES_*`, `PG*`, `REDIS_*`, …), and any
name with a credential word in it (`TOKEN`, `SECRET`, `KEY`, `PASSWORD`,
`PRIVATE`, `CREDENTIAL`, `AUTH`, …); a value that looks like a connection
string, a bearer header, a private key or a JWT, or that holds the client's own
token; and a value with a control character. The refusal names the variable and
never quotes a value.

`contracts/vercel-git-deploy.pact.json` is the hand-authored consumer pact for
the client's deployment and configuration requests, and
`test/vercel-git-deploy.test.ts` replays it through `pactBackedTransport`
(`@hobo/testing-core`). **Status: exercised against a fake transport only;
Vercel has not verified the pact.**

**`hobo cd`: continuous delivery from the binary.** [`CD.md`](CD.md) is
the reference. Every `cd`/`incident`/`serve cd` subcommand takes exactly
the flags it declares (typed by `@hobo/commands`'s subcommand table; anything else
is `Unknown option`) and runs without a Bindle in the working directory. Camps
come from topology files: `--yard <file,...>` or `HOBO_CD_TOPOLOGY` name a
Yard module (`apps/relay/deploy/yard.ts`) or a delivery module
exporting `yards`/`camps` (the runner fleet's `hobo.delivery.ts`), parsed once
with `data-models/cd_topology.proto` (`src/cd-topology.ts`); `pipeline apply
--file <module>` reads the module it applies too. Telemetry is exported only
when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. `test/cd-md-examples.test.ts` runs
every CD.md example against `dist/bin/hobo.js`.

For [prebuilt applications](CD.md#delivering-through-registered-yards), register
the Station, Junction and provider Yards in one trusted module. CD resolves each
service against the destination Camp grant before the first write. Inspect
`trails` in the JSON deployment logs to follow each service through promotion
and rollback. Progressive traffic and data handover require their own registered
Station routing and fenced Trails connections. An embedder of
`openCdRuntime` can pass `importModule` to read those modules itself, as the
Yard tests do instead of replacing the shared default importer; like
`topology`, it is refused for an enrolled Yard.

**Standalone bundle.** `pnpm run bundle:cli` builds a minified, self-contained
`hobo` (36 MB of code, 545 MB with the packages that cannot be bundled, against
3.0 GB for a production install of this package); see [CD.md](CD.md) for how it
locates data files, what it copies, and which release images ship bundled.

**`hobo ci deploy`: HoBo deploys its own CI relay.** The hosted relay
(`apps/relay`) is a HoBo app: its Bindle is
[`apps/relay/src/bindle.ts`](../../apps/relay/src/bindle.ts). `hobo ci
deploy` (`src/ci-relay-deploy.ts`, a subcommand of the `ci` verb beside `hobo ci
serve`) loads that Bindle from the project directory, checks it names no
provider (`assertNoBindleProviderSelection`), places it with the relay's Yard
(`apps/relay/deploy/yard.ts`, loaded and resolved by
`src/platform/ci-relay-yard.ts`, which type-checks a TypeScript Yard module with
`typeCheckTypeScriptModule` before importing it and refuses it with
`HOBO_MODULE_TYPE_ERROR`, as `importTypeScriptModule` does for every TypeScript
Bindle and delivery module. The check runs `tsrs --noEmit` against the module's
nearest `tsconfig.json` and records a pass in `<HOBO_HOME>/cache/module-types`,
keyed by a hash of the module, its local imports and its tsconfig chain.
Each check writes its own temporary project file there, so checks of one module
can run at the same time. For the
relay Yard it costs 0.29 s CPU cold and 0.09 s warm. The Yard names the provider, the project and repository;
the target names a Camp, and the binding rows that Camp requires project the
non-secret settings), and realizes it as one Vercel deployment that HoBo
builds from the checkout of the commit: the non-secret settings first, then one
build staged for preview and promoted, unchanged, to production. Only Vercel Yards are realized (`HOBO_CI_DEPLOY_YARD_PROVIDER`
otherwise). No workflow runs this deploy command: it reads the Vercel token
`owner://HOBO_CD_VERCEL_TOKEN` through the owner's store session, which no
GitHub Actions job holds.

In the portable MCP server, a relay Yard under `deploy/` or `platform/`
imports the same Vercel provider that checks the deployment. This keeps
the provider's identity intact across the plugin boundary. A matching
provider name or copied service mapping alone cannot authorize delivery.
Use the [relay bootstrap example](../relay/BOOTSTRAP.md) with `--dry-run`
in the `ci` tool's argument list to check placement without sending a
deployment or reading a token.

Delivery planning also reads declared secret projections from Yards in the
relay's own Junction, keeping each projection under its source Yard. A declared
Junction is not evidence that provider ownership or connectivity has been
verified; the changed cross-Yard path still needs that evidence.

```sh
# From the repository root. Nothing is sent; no token is read.
hobo ci deploy --cwd apps/relay --ref main --sha <40-hex commit> \
  --team team_… --set HOBO_CI_PUBLIC_URL=https://… --dry-run

# With the owner's store session (HoBo MCP's choose_secret_store): production,
# built by HoBo with the store coordinates bundled in, the cache attached first.
hobo ci deploy --cwd apps/relay --ref main \
  --sha <40-hex commit> --target production --provision --wait
```

| Option | Meaning |
|---|---|
| `--ref <branch\|tag\|sha>` | the git ref the commit is on (required) |
| `--repo <owner/name>` | the GitHub repository; default the Yard's `repository` property |
| `--sha <commit>` | the full commit sha HoBo builds (required); the checkout must be at it |
| `--project <name>` | the Vercel project; default the Yard's `project` property |
| `--target preview\|production` | default `preview`; production is never implied |
| `--team <team_id>` | the Vercel team, else `VERCEL_TEAM_ID`; a canonical `team_…` id, or the token's own scope when neither is set |
| `--set NAME=value` | a non-secret setting to apply for the target's environment first (repeatable): a `config()` `env.*` field, or an input a chosen binding asks for |
| `--provision` | attach the Marketplace bindings the Camp chooses first, idempotently, with the Vercel CLI (`src/ci-relay-provision.ts`); a resource of the same name that is not connected to the project is left alone; a failure is reported, not fatal |
| `--wait` | drive the deployment to READY and verify it, with a 20-minute budget: preview by its Vercel deployment record, production at `HOBO_CI_RELAY_URL`; ERROR, CANCELED or timeout is `HOBO_CI_DEPLOY_NOT_READY` |
| `--dry-run` | print the plan and send nothing |

A real run reads the deploy token from the owner's secret store as the
dedicated deploy reader, with the store coordinates from the owner store
session (`HOBO_CI_SECRET_STORE_SESSION_REQUIRED` without one; none is
committed); a token preloaded in an embedding
caller's vault never bypasses that reader. A `VERCEL_TOKEN` supplied in the
command's environment is ignored. When `--provision` runs the Vercel CLI, HoBo
passes that child the token from the run's fresh vault. The target project must
already exist, with `apps/relay` as its root directory.

Staging identifies its build by the deployment URL that
`vercel deploy` prints, then checks that the build carries this build and
commit (`src/vercel-prebuilt.ts`). It never takes the newest build for the
build, which a retry or another runner may have uploaded. An upload that
prints no URL, or whose build names another build or commit, fails with
`HOBO_CI_DEPLOY_STAGE_FAILED`.

A credential-free binding may omit `deployOidcSubject` or carry the writer's
protected-environment subject. Any other nonempty subject is malformed and makes the
workflow gate fatal rather than a credential-free skip.

What it deliberately does not do:

- **Set a secret.** A `--set` must name a field the app's `config()` schema
  (`relayConfig`) declares with `env.*`; a field declared `secret.*`, an
  undeclared name, and any name or value the screen in
  `src/vercel-env-policy.ts` refuses are all rejected before the plan is
  formed (`HOBO_CI_DEPLOY_SETTING_REFUSED`), in a dry run too, and the refusal
  never echoes the value. The declared secrets are listed by name as "not set
  by this command".
- **Provision storage unasked.** Only `--provision` attaches anything, and only
  the Marketplace rows the Camp chooses (the relay's Upstash cache). A storage
  integration's variables (`DATABASE_*`, `POSTGRES_*`, `REDIS_*`, `KV_*`,
  `UPSTASH_*`, `TURSO_*`, `LIBSQL_*`, `BLOB_*`, `VALKEY_*`) are written by the
  integration, never set here. No store coordinate is ever a Vercel variable:
  every `INFISICAL_*` name, and any `*_PROJECT_ID`, `*_TEAM_ID`, `*_ORG_ID`,
  `*_IDENTITY_ID`, OIDC, subject or binding name, is refused
  (`src/vercel-env-policy.ts`).
- **Override the Yard.** A `--set` naming a setting the chosen bindings already
  set is refused; the Yard is changed instead.
- **Create the project, or reach production, unasked.**
- **Schedule anything.** The Bindle declares the repair schedule; this verb
  does not create a platform schedule or an external trigger for it.

For the hosted CI relay, run `hobo can-deploy` in the relay Bindle directory
through the same HoBo MCP session that selected the CI store with
`choose_secret_store`. This check reads the bound production folder, validates
the runtime configuration and checks the owner account and public origin.
Missing and invalid entries are reported by name only. A dry run describes
the plan without verifying that folder.

Live relay delivery checks the folder before calling Vercel, including when
staging a preview. If the owner channel supports private forms and authorized
writes, HoBo requests only the affected entries and a one-use writer sign-in.
It validates the proposed configuration, writes to the bound folder and reads
it again before proceeding. Use `hobo ci app create` for a new GitHub App.
Keep credentials out of chat, command arguments, project files and deployment
variables. If the store cannot be verified, reconnect in the owner session
and rerun `hobo can-deploy`.

The dry run prints the plan, and `--json` carries it as `data.plan`: a
`VercelGitDeploymentPlan` (`data-models/vercel_git_deployment.proto`, generated
into `src/_generated/vercel_git_deployment_pb.ts`) with its requests formed by
the functions the client sends with. `data-models/vercel_git_deployment.cue`
constrains the record (target is `preview` or `production` and always present;
the placement and the Yard's binding rows always present; no setting whose name
or value looks like a credential; request paths under the API; provisioning
commands are `vercel integration …` with no token argument), and its `fixtures/vercel_git_deployment/valid` files are the command's own
dry-run output for the real relay: `test/ci-relay-deploy.test.ts` compares the
two, so the record the schema vets is the record the command prints. A real run
prints the provider's outputs (deployment id and URL, target, scope, and which
settings were created, updated or left unchanged). **Status: exercised against
a fake transport only; no live deployment was made from this repository by this
change.**

```text
Dry run: nothing was sent to Vercel, and no deploy token was read.
Deploy hobo-ci-relay (kv cache, secret config, queue hobo-ci, queue hobo-ci-intake, queue hobo-ci-lease-steps, queue hobo-ci-plan-usage, schedule hobo-ci-repair, api relay)
  placed by Yard hobo-ci-relay (provider vercel, iad1), Camp hobo-ci-relay/production
  to Vercel project hobo-ci, scope team_hobo, target preview
  from github example/hobo@main (0123456789abcdef0123456789abcdef01234567)
  into a project that must already exist
Settings set for production first (non-secret): HOBO_CI_PUBLIC_URL=https://ci.example.test
Not set by this command (the operator or a storage integration holds them): CRON_SECRET, HOBO_CI_BOOTSTRAP_TOKEN_SHA256, …
Requests to https://api.vercel.com:
  1. GET /v9/projects/hobo-ci?teamId=team_hobo
     always: the project's canonical id, and the deployment production serves
  2. GET /v10/projects/hobo-ci/env?teamId=team_hobo
     always: read what the project holds, before any write
  3. POST /v10/projects/hobo-ci/env?teamId=team_hobo
     {"key":"HOBO_CI_PUBLIC_URL","value":"https://ci.example.test","type":"plain","target":["production"]}
     only if HOBO_CI_PUBLIC_URL is not set for production; a plain production-only value that differs is edited instead, and one already as asked is left alone
  4. GET /v6/deployments?projectId=hobo-ci&limit=100&target=production&teamId=team_hobo
     always: the production build staged for this build (meta hoboBuild)
```

**Credentials from OpenSesame (`HOBO_MCP_HANDSHAKE=opensesame`, ADR-0170).**
The composed `hobo` then relaunches itself once, before composing anything, as
`opensesame dev --agent --schema <generated> run -- <this invocation>` (through
[`@hobo/secrets-opensesame`](../../packages/internal/providers/secrets/opensesame/README.md)), reading
`hobo.credentials.json` (references only) from the directory the verb works in
(`--cwd`, else the working directory), and exits
with the run's status: the command's own, 77 for a tripwire, 128+n for a signal,
1 for a run that left placeholders or never started. The relaunched process
holds an `osr_` surrogate in `VERCEL_TOKEN`; `selectIacProvider` refuses anything
else with `OPENSESAME_PLACEHOLDERS_ONLY` before any request (it runs when the
runtime is composed, so a placeholder run stops there with status 1). Vercel only; AWS is
not brokered. `src/credentials-opensesame.ts`. An invocation that runs no verb
(`--help`, no verb, an unknown verb or option) needs no credential: it is answered
without starting OpenSesame, composed with none.

The `hobo` bin is `src/bin/hobo-launcher.ts`: it answers an invocation that names no verb (`hobo`, `--help`, a usage error) with `@hobo/commands` alone, whose output for those is the same, and imports the composed runtime in `src/bin/hobo.ts` only for a verb (and for `hobo fleet`, which parses its own arguments). That runtime registers its TypeScript loader (`src/typescript-loader.ts`, an in-thread `module.registerHooks` loader that strips types with the exact-pinned `oxc-transform`) for TypeScript bindle sources (`src/bindle.ts`) only when the verb is not asking for help; HoBo does not use `tsx`. `hobo-mcp`'s server registers the same loader before it serves, so `dev`, `plan` and `up` load a TypeScript Bindle through MCP as they do from the terminal. Child processes that run TypeScript (the local deployment worker, a relaunch from source) get the same loader with `node --import`. In the `hobo-cli` image `hobo --help` takes about 0.14 s. The image's bundle names `dist/bin/hobo-launcher.js` as an entry beside `hobo.js` and `hobo-mcp.js`, because the image's `hobo` wrapper starts the launcher; esbuild's code splitting keeps the launcher's `import("./hobo.js")` pointing at the bundled runtime.

`hobo-mcp` relaunches the same way (its tools run the same verbs), stdin and stdout
passing through to the relaunched server, but only with `OPENSESAME_STORE_PASSWORD`
in its environment: its stdin is the MCP stream, which OpenSesame would otherwise
read the store passphrase from. Without it, it starts nothing and exits 1 with one
`hobo: OPENSESAME_STORE_PASSWORD_REQUIRED` line. The library entry points
(`createComposedHoboCli`, `createDefaultYardRuntime`, `openBareMetalYard`) never
relaunch; outside a proxied run they throw the typed `OpenSesameCredentialsError`
when the runtime is composed.

`test/mcp-cold-start.test.ts` starts `hobo-mcp` through the launcher registered in
`.cursor/mcp.json`, unchanged, from a fresh top-level Git checkout in a temporary
directory whose entries link to this repository. The launcher refuses a checkout
nested under another one ("HoBo MCP cannot select a nested Git checkout."), so the
test runs the same way from a top-level clone and from a worktree nested in
another checkout; `test/doctor-agent-tooling.test.ts` at the repository root
covers that refusal.
Its entries link to this checkout, so the launcher would run `pnpm install` here
whenever `node_modules/.pnpm/lock.yaml` differs from `pnpm-lock.yaml`. The test
checks that the two match before it starts the launcher, and fails instead of
installing into a checkout other test runs are using.
`test/live-mcp-fresh-checkout.test.ts` installs a fresh worktree with no
terminal, so its `pnpm install` passes `--config.confirmModulesPurge=false`:
without it pnpm aborts on a node_modules purge prompt
(`ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`).
When the server exits before it answers, the failure quotes the last 4000
characters of its stderr, so a CI run names the reason, such as that refusal when
the runner's temporary directory sits inside a checkout.

The relaunch gets only the Node options that read no environment or code from disk
(`src/relaunch-node-options.ts`): `node --env-file=.env hobo up` does not re-read
`.env` in the run, and `--require`, any `--import` but hobo's own TypeScript loader,
and `--inspect` are left out too, from the command line and from `NODE_OPTIONS`, and
named on one `hobo:` line. A relaunched process that still holds another provider's credential
(`CLOUDFLARE_API_TOKEN`, `AWS_*`, `PULUMI_ACCESS_TOKEN`, … beside its surrogate) is
refused with `OPENSESAME_CREDENTIALS_BESIDE_SURROGATE`, which names the variables and
never their values. `HOBO_PULUMI_LIVE=1` is refused there too
(`OPENSESAME_LANE_NOT_BROKERED`): the live Pulumi engine authenticates with credentials
found outside OpenSesame. The surrogate a proxied run holds stands for Vercel's token
only. OpenSesame can also mint AWS STS sessions through
`createOpenSesameAwsCredentialResolver` (`@hobo/secrets-opensesame`), which `hobo` does
not select yet; `test/opensesame-aws-sts.test.ts` signs an AWS request with one, using
a fake helper and the DynamoDB pact.

Related execution paths:

- **`hobo login`** — fixture/OIDC session under `HOBO_HOME`; full production OIDC/SPIRE is not the default (`src/login-command.ts` `HONEST SCOPE`).
- **Build paths** — compiler-backed app imprints produce real Node bundles with
  runtime assets. Product WASM builds require the real componentizer; product
  container builds use a service Dockerfile with Docker Buildx or self-hosted
  BuildKit (`HOBO_CONTAINER_BUILDER=buildctl`). OCI archives include actual
  manifests, configuration and filesystem layers, with blob hashes and rootfs
  diff IDs verified. All output files and the manifest are replaced together
  after successful generation. Toolchain failures preserve the previous build.

**Pre-release:** `@hobo/cli` is **not published to npm** as a stable install story yet. Prefer the monorepo workspace binary until publish hygiene and CI-proven release land.

## Layering and runtime assembly

`@hobo/cli` sits in the apps layer and composes the packages below it.
`e2e/ci.test.ts` imports `@hobo/ci-gh-actions` by package name, never through
`../` into its files:

```
@hobo/cli (apps, L3)
  ├─ @hobo/commands        (L3)  command factories + createHoboCli
  ├─ @hobo/control-plane      (L3)  gateway, orchestrator, executor, registry
  ├─ @hobo/bindles    (L3)  collection target types
  ├─ @hobo/data-cqrs       (L3)  in-memory actor host
  ├─ @hobo/runtime-local        (adapter, L2)  event store, component host, streamer
  ├─ @hobo/cloud-cloudflare  (adapter, L2)  capability provider
  └─ @hobo/core       (core, L0)  shared ports/types
```

`@hobo/commands` imports no infrastructure adapter; it accepts injected runtimes, and
this package supplies the concrete ones. `@hobo/cli` and `@hobo/core` do not
depend on Hono or any other HTTP framework; framework adapters are shared
packages such as `packages/internal/providers/bindles/hono` (`pnpm add @hobo/bindles-hono`), and
examples only consume them.

`createDefaultYardRuntime()` assembles the cloud `YardRuntime` from existing
constructors:

- **Event store**: `@hobo/runtime-local`'s file-backed event store with a manual
  clock. All deploy verbs share one store, so `up` then `down` fold the same log.
- **Actor host**: `@hobo/data-cqrs`'s in-memory host; each resource is an actor whose
  state is folded from its event stream.
- **Executor and IaC**: `@hobo/control-plane`'s in-process executor over
  `selectIacProvider` (`src/platform/compose.ts`). `createPulumiBackedIacProvider`
  resolves each resource's `ResourcePlan` from the durable `deployment.Planned`
  fact, lowers it with `provider.realize()` to a `hobo.iac-program/v1` program,
  and applies it through `@hobo/iac-pulumi`.
- **Credential broker and registry**: `@hobo/control-plane`'s in-process broker plus a
  provider registry built from `@hobo/cloud-cloudflare`.

`createDefaultDevRuntime()` and `createDefaultCollectionTarget()` assemble
`hobo dev` (runtime-local component host and Streamer, offline) and
`hobo collect`.

A deploy command goes through the gateway, which records past-tense events in the
shared event store. Resource actors reconcile desired and observed state through
the executor; the `DeploymentView` projection is rebuilt from those events, with
snapshot folding, and answers the CLI's queries. `hobo down` replays the same log
to tear resources down in reverse dependency order. Boundary payloads are parsed
by the `@hobo/commands` yard client and the `@hobo/control-plane` gateway; local launch,
receipt and lifecycle records are Protobuf/CUE models parsed through generated
messages. Flags, profile fields, plugin exports and other parsed records are read by
own property only, and records rebuilt from parsed input (CD wire output, the
Agent37 CI proposal) use null prototypes, so keys such as `__proto__` and
`constructor` stay data.

### Local hosting

Run `hobo up` from the application project to deploy its Bindle. For local
hosting, HoBo configures the local Yard, starts the embedded broker and prepares
runtime tools automatically. Existing local configuration is preserved.

Use `hobo doctor` to inspect local configuration, broker state and runtime
tools without installing anything. Pass the same `--home <path>` to both
commands to use a separate HoBo home. Use `hobo down` from the same project to
stop the deployment.

HoBo CD does not deliver to the local provider and refuses it by name.
`@hobo/cloud-local` can take down resources a host registered with it, but it
does not create any, and `hobo down` does not use it.

### Authorized doctor assistance

Plain `hobo doctor` runs the existing checks without invoking a harness.
Use `--offline` to exclude both assistance and repairs.

* `hobo doctor --fix --json` removes group and other permissions from the
  selected owner's `profile.json` on POSIX. It verifies the file again after
  the change. The direct CLI requires a current user profile verified against
  the configured HTTPS OIDC issuer. It never starts sign-in. Review potential
  prior disclosure and rotate any exposed credentials separately.
* `hobo doctor --assist --json` requires a host with an approved runner.
  The runner receives only a fixed instruction and known finding IDs. It
  prioritizes one issue within 30 seconds. HoBo supplies the recommendation.
  The standalone binary has no inference authority by default.
* Combine the flags to request both operations. The repair is fixed by
  `--fix`, independent of the selected priority. A refused or malformed
  answer stops the operation before any change. No repair installs tools,
  writes deployment settings or executes commands from a model.

Inspect `data.assistance` for initial findings, priority and the repair
outcome (`verified` or `unchanged`). On `HOBO_DOCTOR_UNAVAILABLE`, check
permissions and session validity, then rerun plain diagnostics. The host must
supply an absolute home path and bind the session project to the project
directory. Grant the `doctor` port on `profile` only for the requested verbs
(`assist`, `fix`). Advice additionally requires `inference` on the reviewed
adapter with verb `run`. Agent callers need current delegation for each grant.

For embedded clients inject `doctorHost` into `createComposedHoboCli`.
Bind each invocation to a trusted session, authority, inference use, current
eligibility review and a tool-free `HarnessRunner` factory that verifies its
account against the grant. Keep credentials and callback wiring outside the
project. For a previously signed-in Codex profile use the same trusted inputs
with `codexDoctorHost(access, { profile, executable })`. The profile must be
dedicated and owner-only. An absent or different account stops the request.

### Runtime hosts

Host runtimes are separate packages under `packages/internal/runtime/*`. The composition
root dispatches through `serveProjectOnHost` / `getRuntimeHost`.

| Surface | What HoBo runs | Package |
|---------|----------------|---------|
| local component host | bindle entrypoint as `(Request) => Response` | `@hobo/runtime-local` + `packages/internal/providers/bindles/hono` |
| wasm host | bundles `src/<name>.ts` to wasi:http in Wasmtime sandboxes | `@hobo/runtime-wasm` |
| oci host | container images on Kubernetes through kubectl; it can't run private components yet | `@hobo/runtime-oci` |
| cloud-native host | local mock and the explicitly registered Cloudflare remote handler | `@hobo/runtime-cloud-native` |
| mesh env | `x-hobo-env-*` when a Camp injects configuration | Camp mesh |

Records built from entries, such as injected env, service discovery, metadata
and outputs, keep keys such as `__proto__` as data.

`installInternalRouter` routes private hops by opening `globalThis.fetch` as a
`propertyOverlay` from `@hobo/core/scoped-overlay`. Routers installed by
overlapping hosts can be disposed in any order: the most recently installed
router still open handles requests, and `fetch` is the original once all are
disposed.

The bare-metal Yard strips every reserved header a client sends (`x-hobo-*`,
`x-forwarded-*`, `forwarded`, `x-real-ip`; see `@hobo/core/reserved-headers`)
twice: where its public listener turns the Node request into a `Request`, and
again on the mesh hop into a private component, which then carries only the
`x-hobo-env-*` and `x-hobo-bindle-env` headers the router minted from the
Bindle env.

Bindle dependencies declare the runtime they need:

| Factory | Runtime required | Discovery |
|---------|------------------|-----------|
| `b.external({ connectionString, endpoints })` | none | links and public `services__*` endpoints only; no `ConnectionStrings__*` |
| `b.container({ image })` | oci | mesh + Kubernetes Deployment |
| `b.wasmComponent({ source })` | wasm | Wasmtime sandbox |
| `.withReference(...)` | none | alias of `dependsOn` |

The broker refuses placement with `required-runtime-unavailable` when a required
runtime is not installed:

```bash
hobo add runtime-wasm
hobo add runtime-oci
hobo up
```

### Broker targeting

`createBrokerAwareUpCommand` picks the broker in this order:

1. `--broker` / `--broker-uri`
2. `HOBO_BROKER` / `HOBO_BROKER_URI`
3. the default saved in `HOBO_HOME/profile.json` by `hobo login --broker`
4. the local embedded broker and Yard event-sourced lane

Remote brokers are discovered first through `.well-known/hobo-broker`. Anonymous
and `--temporary` deploys require `supportsAnonymous`. A claim rebinds ownership
locally (event store) or remotely (`--broker` + `--token-file <path|->`) without
re-provisioning. The claim token is read from a file or standard input, never
from the command line, so it stays out of shell history and process listings.
`hobo up --anonymous` prints the token once on its own line and a claim command
that reads it from standard input. A session with an agent identity, the HoBo
MCP server and `hobo runbook` steps never receive the claim token or URL.
`hobo up` saves the token in an owner-only file under `claims/tokens` in the
session's own HoBo home, whatever `--home` says, before it places anything. It
then returns the command the owner runs with the same HoBo home to claim the
deployment. `--token-file saved:<id>` in that command reads the saved token, and
a successful claim deletes it. The file also names the broker that issued the
token, and `hobo claim` refuses to send it to another one with
`HOBO_CLAIM_BROKER_MISMATCH`. The next `hobo up` or remote `hobo claim`
with that home deletes tokens that expired more than a day ago, and files
without a readable expiry after 30 days. A program that can read files as the same
operating system user can read it too. If the token directory is unusable, it
refuses with `HOBO_UP_CLAIM_TOKEN_UNSAVABLE` before asking the broker for
anything. If saving fails after the broker answers, it stops before placement
with `HOBO_UP_CLAIM_TOKEN_LOST`. An agent
identity is `HOBO_AGENT_ID`, `HOBO_AGENT_SVID` or `SPIFFE_ENDPOINT_SOCKET`. These
sessions can read `hobo claim status`, but every other `hobo claim` is refused
with `HOBO_CLAIM_UNAUTHORIZED`. Their `hobo up` results also leave out the
HoBo home path and the broker's own error text. Human and agent principals stay distinct: the credential
presenter mints ES256 DPoP proofs and audience-bound JWT-SVIDs, verifying each
before sending it.

### Who can use a deployment

The first account that is signed in when it runs `hobo up` holds the project's
deployment. For every other account `hobo up`, `hobo import` and `hobo claim`
are refused, and `hobo inspect`, `status`, `attest`, `drift`, `erase`, `down`
and `claim status` answer as if there is no deployment. This also applies to
you while you are signed out. A deployment started while signed out can be
inspected and stopped by every account in the project. Run `hobo claim` for your
own account to take it over.

Approved local containers are different. When you start them signed out, the
project records your Linux account, by its user ID, as the holder. Only that
Linux account can run `hobo up` and `hobo down` while signed out. The Linux
account is never used for a broker, a cloud target, `hobo ci` or `hobo cd`.

To move such a deployment to a hosted account:

1. Set `HOBO_OIDC_ISSUER` and run `hobo login` in the project. `hobo up` and
   `hobo down` are now refused until you finish the next step.
2. As the same Linux account, run `hobo claim <account>` with the name of the
   account you signed in as. While the deployment runs, your approval file must
   still be valid.

`hobo login` saves the issuer and tenant with the account, and HoBo compares
all three. The same account name from another issuer or tenant is a different
account, so it cannot start, inspect, stop or claim the deployment. A saved
session that is damaged or does not name its issuer is refused with
`HOBO_PROJECT_SESSION_INVALID`. Delete `.hobo/session.json` in the project,
then run `hobo login` again with `HOBO_OIDC_ISSUER` set.

To hand a deployment over, run `hobo claim <account>`. Nothing changes until
that account signs in to the project and runs `hobo claim` for itself.

A local deployment's holder is recorded in the project's `.hobo` folder and
stays after `hobo down` or a failed start, because its volumes are kept too. These checks separate
accounts that use HoBo. They do not protect the project from a person who can
edit its files.

Validate integration changes with `pnpm --filter @hobo/cli run test`. Vitest loads workspace packages' built `dist` exports through Node rather than re-transforming that dependency graph through Vite; hobo's own source and tests still use the Vite loader. `@hobo/commands` stays on the Vite loader so dynamic bindle imports resolve `.js` specifiers in TypeScript sources.

## Local substrate auto-discovery (`src/local-substrates.ts`)

`seedLocalhostYard()` (`@hobo/yards`, ADR-0157) gives a default localhost
Station exactly one Yard — `yard:local` — decided from capability observations
alone. That seed is substrate-blind: it does not know whether this machine can
run WASM, OCI containers, a WSL2 guest, LXC/Incus, systemd-nspawn, or
Firecracker microVMs. `local-substrates.ts` supplies that axis and registers a
Yard per *available hosting substrate*, so the Station reflects what the box can
actually host.

```ts
import {
  defaultLocalSubstrateProbes,
  registerLocalSubstrateYards,
} from "@hobo/cli";

const { report, yards } = registerLocalSubstrateYards({
  probes: defaultLocalSubstrateProbes(),
  observations: stationCapabilityObservations,
});
```

- `LOCAL_SUBSTRATE_KINDS` — closed, frozen vocabulary: `firecracker`, `lxc`,
  `nspawn`, `oci`, `process`, `wasm`, `wsl2`.
- `defaultLocalSubstrateProbes(env?)` / `parseLocalSubstrateProbes(input)` — the
  only host access. Discovery itself is **pure over the injected probes**: no
  `process.env`, no `execSync`, no network, no clock, no randomness. Tests
  describe a whole machine as data.
  The parsed `env` keeps only string values and is built from entries, so
  a variable named `__proto__` stays data.
- `discoverLocalSubstrates(probes, { now? })` — frozen report, one finding per
  kind, sorted by kind. Two calls with the same probes are deep-equal.
- `localSubstrateYards(report, { observations? })` / `registerLocalSubstrateYards`
  — Yards named `yard:local-<kind>` (`process` keeps `yard:local` and reuses the
  seed's own Yard record). `process` and `wsl2` reuse `seedLocalhostYard()`'s
  rows rather than duplicating its row table.
- `LocalSubstrateError` — typed, fail-closed refusals
  (`LOCAL_SUBSTRATE_PROBES_INVALID`, `LOCAL_SUBSTRATE_REPORT_INVALID`,
  `LOCAL_SUBSTRATE_KIND_UNKNOWN`, `LOCAL_SUBSTRATE_EVIDENCE_MISSING`), each
  carrying a `remediation` naming what to change.

### Detection rules and evidence

| Substrate | Present when | Evidence rows |
|---|---|---|
| `process` | always (this code runs in one) | `platform:<p>`, `node:<version>` |
| `wasm` | a toolchain binary (`wasmtime`/`wasmer`/`wasmedge`/`jco`) **or** Node >= 20's `WebAssembly` embedder | `bin:<path>`, `node-webassembly:<version>` |
| `oci` | a client binary (`docker`/`podman`/`nerdctl`) **or** an engine socket | `bin:<path>`, `sock:<path>` |
| `wsl2` | Linux **and** `/proc/version` carries the `WSL2` kernel marker | `file:/proc/version`, `file:/run/WSL`, `env:WSL_INTEROP`, `env:WSL_DISTRO_NAME`, `file:/proc/sys/fs/binfmt_misc/WSLInterop` |
| `lxc` | Linux **and** an `lxc`/`lxd`/`incus` binary or daemon socket | `bin:<path>`, `sock:<path>` |
| `nspawn` | Linux **and** `systemd-nspawn` on PATH **and** `/run/systemd/system` | `bin:<path>`, `file:/run/systemd/system` |
| `firecracker` | Linux **and** the `firecracker` binary **and** `/dev/kvm` | `bin:<path>`, `dev:/dev/kvm` |

`firecracker`, `lxc`, `nspawn`, and `wsl2` are Linux-only: on any other platform
they are reported absent with the platform as the reason and **no** evidence,
because nothing was probed.

### ADR-0042 fidelity per substrate

| Substrate | Fidelity | Why |
|---|---|---|
| `process` | seed rows (`real` / `simulated`) | reuses `seedLocalhostYard()`, whose labels are already audited (Node HTTP server `real`, in-memory queue `simulated`) |
| `wsl2` | seed rows (`real` / `simulated`) | detected from *inside* the guest, so hosting is the same in-process Node executor as `yard:local` |
| `wasm` | `simulated` | `runtime-local` does not execute real `.wasm` bytes today; a `wasmtime` binary on the box does not change what HoBo executes |
| `oci` | `camp-only` | `@hobo/runtime-oci` schedules through kubectl against a cluster; there is no path that places a workload into the local daemon |
| `lxc`, `nspawn`, `firecracker` | `camp-only` | the substrate is genuinely on the box, but HoBo has no local placement path — satisfying the profile needs a Camp |

### HONEST SCOPE (substrate discovery)

Discovery reports **evidence**, not working capability. Specifically:

- **A binary on PATH is not a running daemon.** `docker` or `lxc` on PATH proves
  the client exists; the engine may be stopped, remote, or unauthorized. When
  only a client is found, the finding's `detail` says "client binary only".
- **A socket on disk is not a reachable, authorized daemon.** No request is ever
  made — no network, no `execSync` — so an engine socket proves a path exists at
  a well-known location, nothing about whether a container would start.
- **`/dev/kvm` existing is not read/write access to it**, and `systemd-nspawn`
  plus a live systemd is not root privilege.
- **WSL1 vs WSL2** is distinguished only by the `WSL2` marker in the kernel
  string. When WSL interop is observed without that marker, the weaker claim is
  reported (`present: false`, evidence kept) rather than an unproven v2.
- **Node's `WebAssembly` embedder runs core modules, not components.** Without a
  toolchain binary the `wasm` finding says exactly that.
- **No substrate row means HoBo executes there.** Only the `process`/`wsl2` rows
  (inherited from the seed) are backed by an executor in this repo; everything
  else is `simulated` or `camp-only` on purpose.

## Resolver-backed deploy lane (`src/resolver-iac-provider.ts`)

`@hobo/core`'s `hobo.resource-resolver/v1` plane calls provider REST APIs
directly — no IaC engine, no state file. Until this module existed it stood
*beside* the deploy path rather than behind it: `cloudflareResolverRegistry()`
and `vercelResolverRegistry()` were reachable from a test and from nothing else.
`createResolverBackedIacProvider()` puts the plane behind `@hobo/control-plane`'s
`IacProvider` port, so `hobo up` / `down` / `drift` can drive it.

```ts
import {
  createFetchHttpTransport,
  createResolverBackedIacProvider,
} from "@hobo/cli";
import {
  cloudflareResolverRegistry,
  guardedCloudflareTransport,
} from "@hobo/cloud-cloudflare";

const iac = createResolverBackedIacProvider({
  store,                        // the durable store holding `deployment.Planned`
  registry: cloudflareResolverRegistry({ accountId, resolveCredential }),
  transport: guardedCloudflareTransport(
    createFetchHttpTransport(globalThis.fetch),
  ),
  credentialRef: "hobo-token://cloudflare/api-token", // a LOCATOR, never material
});
```

`IacProgram` is a thin execution descriptor and carries no desired state, so —
exactly like `src/pulumi-iac-provider.ts` — desired state is **recovered from the
durable `deployment.Planned` fact**, never fabricated: the plan node's
`productId` keys the resolver lookup (ADR-0157) and its `realizationParameters`
become `ResolveRequest.desired`.

The registry must hand out core's `RegisteredResolver`, as
`createResolverRegistry` does. HoBo then stops a change or deletion that a
resolver sends without proof that it owns the resource. The owner travels only in
`ResolveRequest.owner`, never among the desired properties.

The Pulumi bridge hands the engine one resource at a time. Before the first one
is previewed or applied it checks every resource in the app's plan, so a Worker
the engine will not deploy stops the app before its stores are created. `hobo up`
runs the same check before it starts and names that resource with
`HOBO_RESOURCE_NOT_DEPLOYABLE`. A teardown skips the check.

### Selection precedence (`selectIacProvider`)

1. an explicit Pulumi `adapter` override, or `HOBO_PULUMI_LIVE=1` → the Pulumi
   lane (unchanged);
2. no cloud credential at all → the library runtime's in-memory Pulumi backend;
   product `up` uses the persistent local source-Bindle path instead;
3. a cloud credential accepted by the composition → the exact-resource
   resolver plane (Cloudflare with a token and account ID, else Vercel).

The Cloudflare hello-bindle helper requires explicit `fixtureArtifact:true`.
Its teardown checks a receipt, deletes the Worker and verifies absence.
A Worker’s existence alone cannot establish which artifact is deployed.

The Vercel test uses the client directly. It creates a fresh project,
uploads the inline files as a preview by omitting `target`, and waits for
`READY`. The upload, cleanup and absence check use the ID returned by
creation. If creation is unconfirmed, the test leaves the project alone.
An operator can select `test/live-hello-bindle.test.ts` to run these checks
against real accounts. See the
[live provider matrix](../../docs/reference/live-provider-matrix.md).

### Fail-closed refusals (`ResolverIacError`, each with a `remediation`)

| Code | Fires when |
|---|---|
| `RESOLVER_IAC_PLAN_MISSING` | the deployment stream carries no `deployment.Planned` fact |
| `RESOLVER_IAC_RESOURCE_UNPLANNED` | the stored plan has no resource by that name |
| `RESOLVER_IAC_PRODUCT_UNDECIDED` | the plan node carries no `productId` |
| `RESOLVER_IAC_SLOT_UNDECIDED` | the node's capability port is outside the slot vocabulary |
| `RESOLVER_IAC_PRODUCT_UNREGISTERED` | no resolver is registered for that product |
| `RESOLVER_IAC_OUTPUT_RESERVED_KEY` | a resolver output would collide with the `hobo.resolver.` namespace |

`productId` and `realizationParameters` exist only on plans built with Yard
binding authority. **Absent means "not decided here", never "any product will
do"**, so a node without one is refused — the product is never inferred from the
port or the provider id, which is the naming-convention inference ADR-0144
forbids.

### Outputs, diff, and drift

`ResolveOutcome.outputs` land in `IacOutputs` under their own keys (non-string
JSON values are JSON-encoded rather than dropped; encoding is deterministic
because `parseResolveOutcome` sorts keys by code unit). The outcome's own
metadata lands under a reserved `hobo.resolver.` namespace:
`…productId`, `…contract`, `…action`, `…physicalId`, and `…diagnostics` (a JSON array, present
only when the resolver emitted any). A resolver output inside that namespace is
refused rather than shadowed.

### One project, one id

`hobo up` saves a project id in `.hobo/project.json`; commit it. A moved, renamed or
cloned project keeps its id and its resources. HoBo also notes in
`<HoBo home>/projects/<id>` which folder on this machine deployed an id last, and
`up`, `down`, `erase` and `import` refuse, without changing anything, when:

| Code | What HoBo found | What to do |
| --- | --- | --- |
| `HOBO_PROJECT_COPIED` | Another folder holds the same id: elsewhere in this git checkout, or the folder that deployed it last when that is not a clone of this repository | Delete `.hobo/project.json` in the copy; its next `hobo up` gives it an id of its own |
| `HOBO_PROJECT_ID_LOST` | This folder was deployed, but its file is gone | Restore the file; the message names the id |
| `HOBO_PROJECT_ID_UNCOMMITTED` | The CI checkout lacks the current id in HEAD (Yard deployments outside trials) | Run `hobo up` once locally and commit the file |
| `HOBO_PROJECT_ID_MISSING` | Resources are recorded under the folder name | `hobo import` |

Two folders are clones when their git `origin` is the same or, if one has no
`origin`, when they share the first commit. The CD and CI projects that HoBo ships
are one project in every installation.

Only the owning account can import a deployment recorded under a folder name.
If it has a hosting budget, resolve the reservation with its Yard supervisor
before assigning a new id. Otherwise, `hobo import` gives the project its
id and prints the owner mark to set on each of them (`ownerMark` with `--json`). It
changes no resource. `hobo up` refuses a resource that still has the old mark. A
resource whose provider keeps no marks can be named in `HOBO_IMPORT_RESOURCES`. IaC state named after the folder is
refused with `HOBO_IMPORT_FOLDER_NAMED_ESTATE`.

HoBo cannot tell a copied repository from a clone when both keep the id and the
copy is deployed from a machine that never deployed the original, under the same
tenant. Delete the file when you start a project from a copy.

### HONEST SCOPE (resolver deploy lane)

- **Nothing here has run against a live provider.** The whole module is proven
  against an *injected fake* transport modelling a provider account. A live
  deploy additionally needs real credentials, real network egress, and a real
  account — none of which a unit test supplies.
- **`preview` never claims zero changes it did not verify.** `IacDiff.changes`
  is a bare count with no "unknown", so a preview that could not look reports
  `RESOLVER_PREVIEW_UNDETERMINED` (`-1`) and says so in the summary. It reports
  `0` only when every declared parameter was observed *and* matched, except a
  **directive** that `read()` reports nothing for. A directive is a parameter
  the resolver lists in `ResourceResolver.directives` because it says how apply
  or delete acts rather than what the resource is (`restoreScheduled`,
  `forceDelete`; ADR-0175). Such a key is left out of the comparison, and the
  summary names it ("every compared declared parameter matches … Not compared:
  restoreScheduled …"). A directive key that `read()` does report is compared
  like any other. A resolver with no `read()` is always undetermined; so is a
  declared parameter that is not a directive and that the provider's read
  surface has no counterpart for (the change count is then a lower bound, and
  the summary says so).
- **`refresh` errs toward drift.** `IacDriftReport.drift` is a boolean with no
  "unknown" and `drift: false` is the claim "I looked and it matches", so
  anything unverified is reported as drift with
  `hobo.resolver.drift.determined = "false"` and a reason. The one exception is
  the same as preview's: a directive that `read()` reports nothing for is not
  state, so it is left out and named in `hobo.resolver.drift.reason` ("Not
  compared: …") instead of turning the report into drift. For a machine reader
  the same keys are in `hobo.resolver.drift.notCompared`, a sorted JSON list
  present only when a key was left out.
- **Ownership comes from the deployment's own record.** Every request carries an
  `owner` digest of the tenant and deployment, which resolvers
  write on what they create and require back before a change or delete. It also
  carries the `physicalId` of the last recorded apply of the same product, until
  a recorded destroy clears it. An id the resolver reported as `unproven` is kept
  under `hobo.resolver.unproven` and never pinned. The deployment id is the project id in
  `.hobo/project.json` ("Project id" in the
  [commands README](../../packages/internal/core/commands/README.md#project-id)),
  so two projects never share an owner, whatever their folders are called.
  To hand an existing resource to the deployment, list the name the refusal
  quotes in `HOBO_IMPORT_RESOURCES`, separated by commas. A resource that
  carries another deployment's mark is refused all the same.
  Tests read a project's deployment id with `deploymentIdFor`; they never spell
  out the folder name.
- **`destroy` refuses what it cannot route.** "Already gone" at the provider is
  success (the resolvers treat a 404 that way), but a teardown whose plan cannot
  be recovered throws rather than reporting a green no-op over a real, billed
  resource.
- **No credential material anywhere.** `credentialRef` is a locator the host
  resolves at call time; provider error text is redacted by the resolvers
  themselves (`redactCloudflareText` and the Vercel equivalent) and re-raised
  here rather than re-redacted.
- **Preflight reports the resolver lane separately from the backend.**
  `describeDeployTarget` returns `lane: "resolver"` for credentialed
  Cloudflare/Vercel. It does not model explicit
  Pulumi adapter overrides or `HOBO_PULUMI_LIVE=1`; use `selectIacProvider`
  precedence above to determine those paths. Credential presence and a
  preflight `live` flag do not establish provider authorization or readiness.

## Local server and guest execution checks

`serve control` removes both signal handlers when either shutdown signal fires,
and propagates close failures to the command rather than producing an unhandled
rejection. `test/serve-control-command.test.ts` exercises binding, shutdown on
either signal, and returned URLs; it does not directly assert listener counts
or inject a close failure. The WASM guest execution test also checks tenant
environment injection through the separately bundled guest entry, which host
typechecking cannot cover.

### Budget-required local fallback

If the configured Yard cannot collect a manifest, `hobo up` and its preview
refuse to fall back to the embedded local lane when a hosting budget is required.
The fallback cannot reserve or enforce that budget. The command also checks
runtime and flag requirements again while preparing local placement and before
startup. The local fallback snapshots project inputs before loading the Bindle,
binds their digest into placement, and refuses observed changes before startup.
The persistent worker checks the same fingerprint before serving.

The fingerprint covers the project files selected by
`fingerprintLocalDeployment`; it excludes `node_modules`, local control state,
temporary files and the configured HoBo home. Before placement, HoBo copies the
selected bytes and their read/execute mode into a read-only, content-addressed
execution tree and verifies that the copy has the approved digest. Placement
and local execution load that tree, so a later working-tree edit and Node's
module cache cannot substitute a different Bindle. Dependencies in
`node_modules`, absolute or dynamic file
reads, same-user tampering with `.hobo`, and the configured HoBo home remain
outside the snapshot. Direct callers that supply a digest are responsible for
its provenance.

The bounded fallback model projects the following flow. It hides 22 internal
steps and treats the Yard's own result as an external decision.

```mermaid
stateDiagram-v2
  s0: Deployment is requested
  s1: Local fallback considered
  s2: Yard evaluates the request
  s3: Budget requirement refuses the request
  s4: Remote placement continues
  s5: Local workload being prepared
  s6: Yard supplies its own result
  s7: Budgeted fallback considered
  s8: Local preview being prepared
  s9: Local workload starts
  s10: Budget now required before local start
  s11: Local preview is returned
  s12: Budget now required before preview
  [*] --> s0
  s0 --> s1: consider local fallback
  s0 --> s2: ask the Yard
  s0 --> s3: require budget authority
  s0 --> s4: use remote placement
  s1 --> s5: prepare local work
  s1 --> s7: a budget becomes required
  s2 --> s1: the Yard has no usable manifest
  s2 --> s6: use the Yard result
  s2 --> s7: the Yard has no usable manifest
  s1 --> s8: prepare the preview
  s5 --> s9: start local work
  s5 --> s10: a budget becomes required
  s7 --> s3: require budget authority
  s8 --> s11: return the preview
  s8 --> s12: a budget becomes required
  s10 --> s3: require budget authority
  s12 --> s3: require budget authority
```

### Approved local execution copy

The local execution-copy model includes both the in-process path and the
persistent worker. TLC explores 48 states. The projection hides 27 steps that
stay in one visible state and suppresses 15 repeated edit steps. A separate
mutant that starts from the working tree reaches a counterexample after the
final source check; the execution-copy path below keeps the launched digest
equal to the digest placement approved.

The copy holds the project's own files. When a `tsconfig*.json` in the project
extends a file outside it, as a monorepo's shared base does, the copy also
holds that file and every file it extends in turn, under `.hobo-extends/`, and
the `extends` paths point there. Those files are part of the digest, so a
change to a shared base needs a new approval. A base outside the project that
sets a path option (`baseUrl`, `paths`, `typeRoots`, `rootDir`, `rootDirs`,
`outDir`, `include`, `files`, `exclude` or `references`) is refused, because
its paths would change meaning in the copy. A path collected twice with
different contents or mode stops the copy instead of keeping the later one.

```mermaid
stateDiagram-v2
  s0: Local deployment is requested
  s1: Changed or unavailable inputs are refused
  s2: Project inputs are under review
  s3: Approved execution copy is being created
  s4: Placement is authorizing the copied work
  s5: Placement approved the copied work
  s6: Local startup is being prepared
  s7: Startup inputs were checked
  s8: Working files changed after the final check
  s9: Approved copied work starts locally
  s10: Worker is checking the execution copy
  s11: Worker verified the execution copy
  s12: Worker received a corrupted execution copy
  [*] --> s0
  s0 --> s1: refuse unavailable inputs
  s0 --> s2: capture input digest
  s2 --> s3: review the inputs
  s3 --> s4: copy exact input bytes
  s2 --> s1: refuse changed inputs
  s4 --> s5: approve the copied work
  s3 --> s1: refuse a changed copy source
  s5 --> s6: prepare local startup
  s5 --> s1: refuse changed inputs
  s6 --> s7: check startup inputs
  s7 --> s8: working files change
  s7 --> s9: start from the execution copy
  s7 --> s10: start from the execution copy
  s6 --> s1: refuse changed inputs
  s8 --> s9: start from the execution copy
  s8 --> s10: start from the execution copy
  s10 --> s11: verify the worker copy
  s10 --> s12: execution copy is corrupted
  s11 --> s9: start from the worker copy
  s12 --> s10: execution copy is corrupted
  s12 --> s1: refuse a corrupted execution copy
```

## Wiring: turning the built pieces on

`hobo ci serve` turns on three relay pieces of ADR-0183 only when asked:
relay mode follows the project's `.hobo/ci.json` `relayJobs.answer` (never
the shell), automatic retry needs `HOBO_CI_AUTO_RETRY=1`, and the authenticated
read API needs `HOBO_CI_READ_API=1`. The pull-admission poller starts relay
mode’s rescue and sweep after each poll without waiting for them. See
[CI.md](CI.md#host-a-local-relay) and the
[relay wiring](../../packages/internal/providers/ci/gh-actions/README.md#wiring-turning-the-built-pieces-on).
`test/ci-serve.test.ts` checks relay mode with the project setting on and off. Built, not proven: no serve has claimed a check job from GitHub yet.

## Signing out of HoBo

Run `hobo login --logout` from the project where you signed in. Add
`--home <path>` to select another HoBo home or `--json` for one machine-readable
result. Sign-out works offline, including in CI. It closes this process's relay
session, clears the selected profile session and removes the current project's
`.hobo/session.json` only when the token, principal and tenant match. A repeat
is safe. It preserves station, broker, rail and Alchemy settings.

Run `hobo fleet logout` separately to delete the local fleet person token.
Fleet help and logout work offline even after a HoBo session expires.

Sign-out does not revoke issuer tokens, log out another process, scan other
projects, or disconnect the owner's secret store. Revoke credentials at the
issuer to invalidate copies elsewhere. Use `hobo login --revoke` separately
for Alchemy sessions. Use `hobo login --relay <https-origin> --revoke` to sign
the owner out of a CI relay on every machine
([CI.md](CI.md#reconnect-after-a-restart-hobo-login---relay)). Sign in again
after changing issuers.

HoBo replaces profile and project session files atomically with private files
(mode `0600` on POSIX). Keep their directories under your account and remove
group or public write access. A linked or malformed session file can prevent
cleanup. Check ownership and file integrity before retrying.

## Flags a command may read or suggest

Each command is typed with its verb (`CommandModule<"access">`), so its handler
can read only the flags `@hobo/cli-shell` declares for that verb; reading another
one does not compile. `src/cli.ts` checks the whole table with
`satisfies VerbCommands`. `hobo ci`, `hobo cd` and `hobo fleet` parse their own
arguments from the tables next to their parsers (`CI_OPTIONS`, each
`CiCommand.optionsFor`, `acceptsCdReleaseOption` and `FLEET_OPTIONS`).
`test/suggested-options.test.ts` runs every command named in this package's
sources and guides through those parsers and fails with the file, line and flag
of a suggestion the parser refuses.

## Alchemy Auth & Better Auth Onboarding (`hobo login --setup | --resume | --revoke`)

`@hobo/cli` declares `@alchemy.run/better-auth`, `@alchemy.run/doppler`, `@alchemy.run/infisical` and `alchemy` as its own dependencies. `@hobo/iac-alchemy` lists them only as optional peers, and the `hobo-cli` release image installs just what `@hobo/cli` declares, so without them the CLI fails to start with `ERR_MODULE_NOT_FOUND`.

`src/alchemy-auth-bootstrap.ts` wires `@hobo/iac-alchemy/environments` (`HoboAuth` `AuthProvider`, `createHoboSecretProviders` with `Secrets.ProcessEnv({ disabled: true })`, `Stage`), `@hobo/identity-better-auth/alchemy` (`readHoboBetterAuthConfig`, Node `node:sqlite` Kysely dialect, schema check), and `@hobo/iac-alchemy/domain/identity` + `@hobo/iac-alchemy/host/identity` (`AuthOnboarding` Alchemy Domain on SQLite) into `hobo login` and `hobo doctor`:

Pass exactly one of `--setup`, `--resume` and `--revoke`. The workspace, box,
storage, session, issuer and signing-key options that `hobo login --help` lists
apply only with one of them; `hobo login` refuses them alone (`HOBO_USAGE`). They
need the owner's store session, which only HoBo MCP holds: call
`choose_secret_store`, then the `login` tool with the mode. In a shell each mode
stops with `HOBO_AUTH_OWNER_STORE_REQUIRED`, says so and changes nothing.

`src/alchemy-auth-custody.ts` reads `HOBO_AUTH_SECRET` from that store and keeps
the Better Auth session cookie there as `HOBO_AUTH_SESSION_COOKIE`, so `--resume`
works after a restart. A confirmed `--revoke` replaces the cookie with
`signed-out`. Nothing secret reaches the profile, a file, the environment or a
tool result.

- **Initial setup (`hobo login --setup`):** resolves `owner://HOBO_AUTH_SECRET` from the owner's secret store via Alchemy Secrets (never from `.env` or ambient `process.env`), migrates the Better Auth store, drives `AuthOnboarding` (`BeginOnboarding` → `ConfigureBetterAuthIssuer` → `BootstrapAuthWorkspace` saga → `Ready` → `EstablishAuthSession`), and writes only non-secret metadata (`alchemyAuth`: workspace ID, `owner://` signing-key locator, `sha256:` key fingerprint and session handle digest, box ID, expiry) to `$HOBO_HOME/profile.json`. When the owner store still holds the cookie of an earlier session, setup deletes that session from the auth store once the new cookie is stored. `previousSession` reports `revoked`, or `unknown` when the old session may still be live, and the message then says why. If the owner store refuses the new cookie, setup fails and the session you had keeps working.
- **Store migration:** `src/better-auth-store.ts` binds the store as the
  relational `hobo:data` resource `auth_db`, plans its schema with
  `@hobo/packs-better-auth` and applies it through the gated executor in
  `@hobo/trails`. `<auth-db>.migrations` journals each run, so an interrupted
  setup resumes, and a store that was deleted or replaced is migrated again.
  Pre-migration snapshots (`<auth-db>.snapshot-<uuid>`) hold sessions and
  password hashes. A completed migration deletes its own snapshot. One from a
  stopped migration is kept, even after a later setup succeeds. Setup lists every
  copy that remains (`data.keptStoreSnapshots`), so delete each one once you no
  longer need it. A store that already fits is only checked, without a snapshot.
  Setup also removes other users' access to an existing store
  you own; group access stays, and the lock and journal beside the store follow
  it once their owner runs setup again. If `<auth-db>.migrations` itself cannot be
  opened, setup says so and leaves the store alone: move that file away to start a
  new record. Only
  one setup uses a store at a time: a second one waits up to a second, then
  stops with `HOBO_AUTH_STORE_NOT_READY`. Columns and indexes you added are left
  alone, but a store whose Better Auth columns
  have other types or allow null where Better Auth does not is refused
  unchanged. Setup then checks the store against the installed Better Auth
  version. If either step fails, setup stops with `HOBO_AUTH_STORE_NOT_READY`
  before it changes the workspace, so you can fix the cause and rerun it.
- **No session cache:** every session check reads the auth store, so a sign-out
  on one box ends the session on every box that shares the store. Setup no longer
  offers `--storage secondary-sqlite`. A profile that names it is read as
  `sqlite-shared`, and `better-auth-secondary.sqlite` files are unused. Delete
  them once every box runs this version: a box on an earlier version still trusts
  them, so it can accept a session after `--revoke` until its cached copy expires.
- **Interrupted sign-out:** `$HOBO_HOME/ended-auth-sessions` keeps the session's
  digest and id, never its token, until a revoke is confirmed. If the process stops
  after the store ended the session, running `--revoke` again can confirm it.
- **Same-box restart & cross-box reuse (`hobo login --resume`):** re-resolves `owner://HOBO_AUTH_SECRET` from the owner's secret store, verifies the Better Auth session cookie and confirms its handle digest and principal match the active `AuthOnboarding` session before authorizing a new machine (`--authorize-box`) and committing `ResumeAuthSession`.
- **Cross-box revocation & rotation (`hobo login --revoke`):** forwards `--stage`, reports `revoked: true` only when Better Auth names the session for the held cookie and answers `/sign-out` with `200`, and revokes only the recorded session id, never one HoBo derives; without the cookie it returns `HOBO_AUTH_REVOCATION_UNCONFIRMED` with `revocation: "unknown"` at once and records no revoke; for any other answer it waits while the issuer retries the sign-out up to five times, about 15 seconds, then returns the same code, keeps the cookie, and says the session may still be live. The undelivered sign-out stays on record: any later login command tries it again, and running `--revoke` again reports the new outcome. A retry never counts a session as gone while the auth store still has it, so it also needs the issuer and signing key the session was created with. HoBo never signs out a session whose cookie does not match the revoked one; rotating `owner://HOBO_AUTH_SECRET` invalidates existing sessions immediately.
- **Diagnostics (`hobo doctor`):** reports `data.alchemyAuth` readiness (`configured`, `authProvider`, `signingKeyLocator`, `boxId`, `allowCrossBoxReuse`, `sessionExpired`) without exposing secret values.
- **Toolchain (`hobo doctor`):** in a project with `mise.toml`, `data.toolchain` compares the installed `node`, `pnpm` and `turbo` against their pins in `mise.toml` and the `package.json` `packageManager`/`turbo` entries, and runs `mise doctor` and `pnpm doctor`; each drift or reported problem becomes a remediation line.


### Provider terms at registration

GitHub Actions, Blacksmith, and Depot publish their recorded terms URL and
review date in the capabilities manifest. `hobo add` shows the reference at
installation and returns it as `data.terms` in JSON. The operator's own vendor
agreement governs usage. Older capabilities documents may omit the reference.

## Record live evidence for Netlify's anonymous site

`hobo attest netlify` tests Netlify's anonymous deploy with the owner at the
terminal, signs the result with the owner's key and writes it to
`<HoBo home>/evidence/netlify-anonymous-static-site.json`, where `hobo offer`
reads it. It is for people who maintain provider evidence. It has been tested
only with stand-ins, never against Netlify.

Before it creates anything, it refuses when:

- there is no interactive terminal, or it runs in CI;
- the recorded reading of Netlify's pages has passed, or is about to pass, its
  90 days;
- the owner's secret store lacks `HOBO_EVIDENCE_SIGNING_KEY` (an Ed25519 private
  key in PEM form) or `HOBO_NETLIFY_OWNER_TOKEN` (a Netlify personal access
  token);
- no trust root under `<HoBo home>/trust-roots/` accepts that key for Netlify.
  The refusal prints the file to save, because trusting a key is the owner's
  decision.

After the owner types `publish`, it deploys two small password-protected pages.
The owner claims the first in the browser and pastes back the address Netlify
shows; HoBo deletes that site at the end. Nobody claims the second, and HoBo
watches until Netlify removes it, which Netlify documents as one hour. The
evidence is published only when it passes the same trust gate that `hobo offer`
uses. If a site could not be confirmed gone, the result names it.

Source: `src/provider-evidence.ts`; tests: `test/provider-evidence.test.ts`.

## Check a folder or pinned image without running it

Run `hobo inspect source --cwd ./checkout` before importing an existing
project. For a workspace, add `root=apps/web`. To inspect an image, supply
`image=registry.example/team/app@sha256:<digest> port=8080` with a real
64-digit SHA-256 digest. Tags cannot identify an immutable build.

`hobo inspect source --help` shows the project declaration and winning
settings for a staging example. Append `--json` for automation. This command
runs before account setup, runtime initialization or source execution.
If detection is incomplete, correct the reported inputs before building.

## Review a CD proposal

Use `hobo cd propose` with `--preview`, the release and target digests,
the expected version and a reason. The preview requests no approval and
performs no deployment. For example, with the identifiers from a scoped
release read, run

```sh
hobo cd propose --app "$APP" --subject "$RELEASE_ID" --target-id "$TARGET_ID" \
  --expected-version "$VERSION" --reason "$REASON" --preview --json
```

Review the returned plan, source, destination, policy and predecessor.
Then replace `--preview` with `--reviewed --idempotency-key "$KEY"`,
using the exact `preview.idempotencyKey` from that response. Keep the
other arguments and identity unchanged. The delegated MCP CD tool uses
the same arguments and requires the matching Camp and proposal grant.
An agent must use its own preview key. A stale plan requires a fresh
read and review. A lost write receipt should be retried with the original
arguments and key.

The authenticated operator listener accepts a read-only POST to
`/v1/cd/actions/preview-proposal` with a v1 proposal draft. Its inspected
receipt lists the derived key, plan, target, source, policy and predecessor
digests in that order. The preview uses the same request limits and
session checks as action submission. Bind the controller's
`proposalInventory` to a verified reader of current tenant, target,
state version, revision, exposure and promotion digests. Health counts
alone cannot establish exposure. Without that reader, preview and
agent proposals fail closed. Human bearer grants remain user-only.
Delegate an agent through a separately authenticated operator session.

The MCP CD tool can also read a pipeline's promotion graph. See
[Promotion graph over MCP](CD.md#promotion-graph-over-mcp).

`test/cd-production-graph.test.ts` drives this controller review end to
end: it prepares the review, dispatches and replays the first target, then
advances the graph. The case alone takes about 10 s, the default limit, so the review setup
and the case each allow 30 s, as the replay step already did.

## Monitoring transports and operator control

A trusted host can pass a restricted `AuthContext` from `@hobo/mcp` to
`serveMcpStdio` or use `handleMonitoringPost` with a verifier that checks
the request credential, audience, project, tenant and live role. The POST
adapter rejects local operator authority. It supports JSON-RPC POST and
cursor polling. There is no server-sent event stream. Discovery and
`hobo://monitoring/` resources reflect the current grant. See
[the MCP query limits](../mcp/README.md#scoped-monitoring).

`hobo-mcp --monitor <absolute project dir> [--camp <camp>]` serves one
project read-only under the `sre` monitoring profile. The Camp defaults to
`local`. It lists `cd` (status and logs only) and the first three sources
below. `--signals <absolute registration file>` adds the others for one
service. A source the registration does not configure is not listed.
The monitoring server loads what these three sources read before it serves,
so a slow start never uses up a read's 3 seconds. The full server loads the
CI argument parser and the access command on demand.

| Source | Rows |
|---|---|
| `monitoring-health` | One row for the `hobo up` lease in `.hobo/local-deployment.json`: `healthy` while its process runs, `unhealthy` once it stops. No deployment, no row. |
| `monitoring-releases` | Every deployment record: the Yard deployment from the event log, the current `hobo up` lease (dated by its start time, `healthy` or `unhealthy` like the health row) and up to 200 CD promotions from the HoBo home journal, oldest first. A live deployment is `healthy`. |
| `monitoring-incidents` | The failed, rolled-back and rejected promotions, and a rejected, rolled-back or blocked Yard deployment. |
| `monitoring-application` | One row per application metric (`errors`, `latency`, `saturation`, `dependency`, `business`) of the candidate release, with its state against the registered limit. |
| `monitoring-provider` | The same for infrastructure metrics (`health`, `network`, `capacity`, `routing`). |
| `monitoring-metrics` | The candidate's latest value of each metric. |
| `monitoring-compare` | Five one-minute pairs of baseline and candidate values per metric. |
| `monitoring-slo` | For each metric with an `objective`, the share of the last five minutes within its limit. |
| `monitoring-alerts` | The state of each metric's release watch, minute by minute. |
| `monitoring-traces` | The sampled spans of the service and its registered dependency. |
| `monitoring-trace-detail` | One trace of the window: the latest with an error, otherwise the slowest. |
| `monitoring-dependencies` | The spans that have a parent, which join a call to its caller. |
| `monitoring-logs` | Time, severity and trace reference of the service's log records. |

Monitoring, `hobo inspect`, `hobo inspect graph` and `hobo drift` read one
set of deployment records (`src/deployment-records.ts`): the Yard event log,
the local `hobo up` receipt and the CD promotions. Each reports the live
records as `data.live` (inspect, graph and drift) or as `healthy` rows, so
they agree on what is running. Inspect and graph also list every record in
`data.deployments`, and a source they could not read in `data.unreadable`.
`test/deployment-records.property.test.ts` drives `hobo up`, a Yard deploy,
CD promotions and `hobo down` in random order and checks the views agree
after each step.

`monitoring-health` reads only the local lease. It does not open the Yard
event log or the CD journal. Release and incident queries still check all
three sources. If a required source cannot be read, the query fails instead
of returning an empty page. Other tools are not served, so register this server beside
the full `hobo-mcp` rather than in place of it. The HoBo Claude app reads
from it as `hobo-monitor`.

### Service signal onboarding

A signal registration names one service, the dependency to tell it apart
from, the baseline and candidate release, and the backends to read.
`data-models/cd_signal_registration.cue` defines it, and
`data-models/fixtures/cd_signal_registration/valid/all-sources.json` is a
complete example. The releases and placement are what the operator declares.
HoBo does not check them against the deployment ledger.

| Section | Backend | Checked against |
|---|---|---|
| `metrics` | Prometheus HTTP API | Prometheus 3.17 |
| `traces` | Jaeger 2 with API v3 | Jaeger 2.23 |
| `logs` | Loki 3 with structured trace context | Loki 3.7 |

1. Label each metric series with its release cohort. Give every metric a
   `baseline` and a `candidate` query that returns one series over a `[1m]`
   range, and `traffic` queries that return requests in the same minute.
   Fractions run from 0 to 1 and durations are in seconds.
2. Set each `limit`. It is an upper bound, except for `dependency`,
   `business`, `health` and `routing`, where it is the lowest good value.
   A fraction's limit is at most 1, so write 5% as `0.05`.
3. Export spans and logs through one collector with `service.name`, a trace
   identifier and a span identifier. Sample at the collector: a five-minute
   window holds 256 spans and 256 log records, and a fuller one is refused.
4. Name a backend credential as `"credential": "owner://<NAME>"`. HoBo reads
   it from the owner's store and sends it as a bearer. An endpoint is
   `https`, or `http` on loopback, which never goes through a proxy.
5. Register the server and call `tools/list`. Metrics, traces and logs answer
   after the first complete minute, states and comparison after five.

`hobo-mcp` reads the backends itself, metrics once a minute and traces and
logs every ten seconds, and answers clients from the last complete minute
without a backend query. Each published window has its own grant version, and
a cursor from an earlier one is refused, so start that source again without
it. A request in the two seconds between two windows waits for the next.
A window can be published again in its first seconds, under a new version,
when a slow backend answers or an exporter delivers a span or record late.

Evidence that is not complete is refused, never shortened. That covers a
backend that did not answer for more than 30 seconds, a span or record that
arrived more than 30 seconds late, a full window and a metric without
traffic. One that arrives more than a minute late goes unnoticed. A metric without
evidence is `unknown` in `monitoring-application` and `monitoring-provider`.
The host also writes one line to standard error when a backend stops or
resumes answering. A trace that runs longer than a minute is not collected,
and spans of services other than the two registered ones are left out.

**Read the cause.** Provider pressure degrades both releases, so
`monitoring-compare` shows equal baseline and candidate values,
`monitoring-provider` is `unhealthy` and dependency spans fail. An
application regression degrades only the candidate, with a healthy provider
and dependency. Anything else leaves the cause unknown.

**Serve over HTTP.** Add `--listen <port>` (0 picks a free one) to serve
JSON-RPC POST on `http://127.0.0.1:<port>/mcp` instead of standard streams.
The host writes one JSON line to its standard output with `url`, `bearer` and
`expiresAt`, and a new line about four minutes before each bearer expires.
The earlier bearer stops working then. Read the lines from the program that
starts the host, do not store them, and close the host's standard input to
stop it and revoke the bearer. It refuses to start on a terminal, and when
`HOBO_MCP_TOOLS` leaves out `cd`.

**Latency and cost.** Measured on 2026-12-26 with five metrics, 8 requests a
second and local Prometheus 3.17, Jaeger 2.23 and Loki 3.7, on one 4-core
Linux container:

| Measure | Value |
|---|---|
| Backend requests | 12 to Prometheus and about 7 each to Jaeger and Loki a minute, whatever the number of clients |
| One tool call over standard streams | 3 ms median, 7 ms at the 95th percentile |
| One tool call over HTTP | 5 ms median, 8 ms at the 95th percentile |
| One backend request | 3 to 28 ms to Prometheus, 2 to 8 ms to Jaeger, 5 to 7 ms to Loki |
| Start to first `tools/list` | 5 seconds, three hosts starting together |

Prometheus gets two requests a minute plus two for each metric.

**Roll back.** Remove `--signals` and restart the server. Health, releases
and incidents stay, and HoBo CD's own checks, alerts and rollbacks never
depend on this host.

### Governance observation

`hobo-mcp --monitor <absolute project dir> --camp <yard/camp> --govern
"<accountable owner>"` serves one Camp of the CD journal under the
`governance-observer` profile and records what needs a person's attention.
It is off unless you pass `--govern`. Declare the Camp in the owner's
topology or `HOBO_CD_TOPOLOGY`. `--listen` works as above. `--signals` needs
its own server, because the two profiles grant different sources.

| Source | Read from the CD journal | Proposed when |
|---|---|---|
| `governance-drift` | The Camp's latest reconcile observation. `unknown` when that pass has not inspected the Camp | A resource differs from its Set |
| `governance-health` | The Camp's readiness, reachability, lease, credential and claim conditions | Any of them is false |
| `governance-violations` | The Camp's latest enforced compliance result. `unknown` when it could not be evaluated | It is noncompliant |
| `governance-approvals` | The promotions waiting for approval in this Camp | One has waited 12 hours, half of the approval window |

`governance-budget` is not served: HoBo keeps no local budget state, so a
call to it is refused.

The host scans when it starts and every five minutes after that. A new
finding appends one proposal to the CD journal and writes one line to
standard error. `hobo cd camp show <yard/camp>` lists the proposals. HoBo
sends them to nobody and acts on none of them.

A finding that lasts keeps its ID, so another scan, a restart or a second
server records nothing, also when that server has another project directory
or `HOBO_MCP_TENANT`. It is proposed again after it clears and returns, or
when the Set, the drifted resources, the violated rules or the failing
conditions change. Changing the owner does not propose it again.

The sources report what the CD journal holds, as `hobo cd camp show` and the
CD read API do:

- The CD service evaluates health and compliance. While it is stopped, the last
  result stays, and so does the last violation after a Rail loses its posture.
- An approval for a later stage of a running rollout is not included.

The server reads a topology module once. Restart it after you change that
file. A JSON topology is read again on every scan.

A missing Camp or a journal that fails to open or answer within a minute
produces one warning on standard error until it recovers. The tools stay
listed and refuse reads in the meantime.

**Stop governance observation.** Stop every observer for the Camp and wait
for each process to exit. For a host started with `--listen`, close its
standard input to stop it and revoke its bearer. Recorded proposals stay in
the CD journal. Check them with `hobo cd camp show <yard/camp>`.

Leave the observer stopped unless a separate monitoring profile is approved.
To restore a previous read-only SRE monitor, use its original project and
Camp name. For example, if the approved SRE Camp was `prod`, run

```sh
hobo-mcp --monitor "$PROJECT_DIR" --camp prod
```

Use an absolute project directory. Removing only `--govern` and its owner
leaves a value like `--camp deploy/prod`, which the SRE monitor rejects.
Check that `tools/list` no longer includes any `governance-*` tools.

**Archive scan decisions.** Each scan appends one line per authorization
decision to `governance-audit.jsonl` in the HoBo home. HoBo does not rotate
this file. Stop all observers sharing that home and wait for them to exit.
Record the file's SHA-256 digest and line count. Move it to a unique private
archive on the same filesystem and keep it owner-only (0600). Check that the
digest and line count still match. Preserve every line under
the tenant's audit retention policy. Event IDs and sequence numbers repeat
across scans. For export, identify each record by archive and line number.
When authorized to resume, restart with the original `--govern` arguments
and check that the next scan creates a new file.

Keep monitoring separate from `createAgentOperator`. A trusted host must
resolve the latest run, actor grant and independent human decision inside
an exclusive run and environment lease. The review service authenticates
a different human from the requesting agent and its owner, then grants
the selected action on the exact `operatorDigest` resource at
`hobo:agent-control` until the earlier of the approval and proposal expiry.
Never accept lease or reviewer fields from a tool request.

The supplied `consumeOnce` must atomically claim the current decision,
debit its rate budget and append audit evidence before dispatch. Preserve
that claim across restart. Invalidate `current()` on session revocation,
supersession or lease loss. Reconcile uncertain delivery by digest before
considering a new proposal. Set the role ceiling to observe when verification,
policy or tested recovery is unavailable. Human cancel, deny and quarantine
do not depend on model health. Resume requires a fresh decision.

Queue access cannot publish. A publisher cannot reverse a deployment.
Pass `operator.reversal(runId)` as the authorization callback to the
supervised delivery advisor for the exact current Set and predecessor.
The operator initiates a request only. Verify actual recovery independently
before closing an incident.

## Approve a phone in Vercel Sandbox

Use a fresh, dedicated sandbox in the relay project with one HTTPS route to
port 3100. Only the owner and their authorized operator should have sandbox
control. Keep every other port private. Use the pinned CLI and relay builds
from a clean Hobo-Labs/HoBo checkout of main. Disable request and response
recording. Never snapshot a machine with an active session.

The operator starts `node apps/cli/dist/bin/relay-phone.js serve <origin> <sha>`
from the repository root. Use the exact sandbox HTTPS origin without a path
and the full reviewed commit. Share only the root URL. The owner opens it
on their phone and taps **Connect this phone**.

1. Run `node apps/cli/dist/bin/relay-phone.js status` through the authenticated
   sandbox control. It returns public device names and release progress.
2. Ask the owner through the original trusted channel to confirm the exact
   displayed name. If it matches and the owner approves, run
   `node apps/cli/dist/bin/relay-phone.js approve <device-name>` through that
   same sandbox control. Never approve based on a request appearing alone.
   Requests expire after ten minutes. One approval closes enrollment.
3. The owner returns to the same tab. The confirmed phone opens the private
   review automatically. No pairing code or additional tap is needed.
   Review the pinned release and targets there. Only HoBo collects the store
   selection and handles provider sign-in. Never put credentials in chat.

Browser approval only opens the review. The existing owner session,
configuration and preview checks still govern production. This temporary
host keeps the store connection in memory. It cannot serve as a persistent
Bitwarden reader. Keep the sandbox alive through verification. For an
uncertain outcome, preserve its delivery journal and reconcile with Vercel
before another attempt. End the session and stop the sandbox after verification.

## Pair a browser for relay delivery

From a trusted desktop, fetch `origin/main`, check out that revision in a clean
HoBo workspace and build the CLI and relay. Run this in a private terminal
at the repository root.

```sh
pnpm -C apps/cli run relay:desktop
```

HoBo reserves an available port on `127.0.0.1` and uses that listener for the
invitation and pairing. It opens the local browser without a hosted preview or
ChatGPT sign-in. Keep the terminal open. If the invitation page doesn't load
within one minute, HoBo closes the invitation. Check your default browser
before retrying. Once the page loads, select **Start pairing**, then
**Pair browser**. Review the revision and both Vercel targets before approving.
HoBo checks the previous store choice first. Add `--reuse-only` to stop before
pairing if this checkout has no saved sign-in. An authorized store and a
qualified preview are still required for production.

If the desktop stops before pairing, run the command again from the same
checkout and OS account. A new invitation replaces the expired one. If a
deployment may have started, reconcile the delivery journal with Vercel
before retrying. A desktop session cannot serve as a persistent workload reader.

A trusted host can import `runOwnerDevice` from `@hobo/cli/owner-device`.
Supply an owner-only HTTPS `origin` forwarding to an isolated `port`, the
clean relay checkout’s `apps/relay` directory as `cwd`, and the 40-character
`revision` on main. The listener binds all interfaces. Block direct access
to the port and preserve Host and Origin. The host and HTTPS gateway must
be trusted to serve the browser code. Disable request recording and use a
dedicated process with isolated HoBo state. Never expose this on a public
tunnel or use an untrusted checkout.

Deliver the verification URI and user code from `announce` privately to
the requesting owner. Never log either. Pair within ten minutes and keep
the same tab open. Reloading it uses a rotating, single-use reconnect
ticket in sessionStorage. Treat the tab and origin as private. The host
retains the selected store, scoped vault and pending step in memory. A
reload replaces the previous transport without extending expiry or
replaying an answer. No provider credentials, PIN or form values are saved
in browser storage. If tab storage is disabled, stay on the original page.
Five incorrect attempts or a lost session require a new
invocation. Review the revision and targets before selecting the store.
This pairs HoBo’s MCP forms. Bitwarden still requires its own enrollment
and device approval. Provisioning can create a project or collection, grant
machine access and issue a one-day token that survives the session. Never enter a master password or MFA code in HoBo.

The host runs preview and then production with provisioning and the
existing CI delivery gates. Both use the same in-memory CI owner session.
Use `report` for status and result codes and `signal` for cancellation.
The session closes on exit, cancellation or after thirty minutes. Cancellation
prevents subsequent targets. A target already running may finish. Check the
delivery journal before retrying.

For standalone pairing on the trusted owner HTTPS origin, set `privatePreview: true`.
Deliver the private `previewUri` directly to the owner. The page supports code
copy and prefill and refuses framing. This mode also works in local desktop mode.
A ChatGPT-hosted preview requires its own gateway login and explicit opt-in.
Keep it disabled when the owner wants independent sign-in.

For an owner-only ChatGPT preview, set `chatgptPreview: true` and send
the complete `previewUri` from `announce` privately. Treat the link like
the one-time code. Select **Copy code** to copy it or **Open in browser**
to fill it in automatically. The standalone page accepts both `#code=…`
and legacy code fragments. A random `?prefill=` handle lets the new tab
request the code once from the open preview over a same-origin browser
channel if navigation drops the fragment. If the browser isolates the
tabs, paste the code manually. Never put the code in a query parameter.
Both pages clear the transfer URL from browser history. Only the
introduction can appear inside ChatGPT. The owner must
still select **Pair browser** and review the requested operation.
Do not log, publish or forward these links.

On a private desktop running the owner process, set `localDesktop: true`
and use exactly `http://127.0.0.1:<port>` with the same unprivileged port.
This mode binds exclusively to IPv4 loopback. Keep the browser on the same
machine. Never forward or publish this listener. Both pages refuse framing.
With both options and an `invite` callback, opening the private desktop
invitation starts no timer until the owner selects **Start pairing**.
The same tab then receives the prefilled code. Keep the invitation private
and disable HTTP header logging.
The browser treats loopback as a secure context for Web Crypto.

For a standalone browser, pass an optional `invite(url)` callback to
`runOwnerDevice`. Deliver that private link to the owner outside an iframe.
Opening it does not issue a code. The first same-origin **Start pairing**
submission starts the ten-minute window and calls `announce` immediately.
Deliver the code separately to the owner. Unused invitations expire after
thirty minutes. Without `invite`, the host announces a code immediately.
Keep links, codes and form contents out of logs. A paired browser still
requires deployment consent and a working store session. A `refused` report
means neither deployment started. Only share the public result code.

Before provider approval, **Back** discards the current form and returns
to store selection. **Try again** keeps the selected store after a
correctable sign-in or settings error if it is still offered. Neither step extends the paired
session or resubmits a deployment. Enter credentials again when prompted.
For Bitwarden cloud, select a region. Only select self-hosting if you run
your own server. Confirm Bitwarden organization membership before approval.

The owner host loads the same TypeScript support as the CLI and checks both
deployment plans before announcing a code. A successful store sign-in belongs
to the paired HoBo session for that project and CI family. A failed target
does not discard it. Keep the paired tab open. **Retry** is available only
for a failure known to precede dispatch. Recheck the pinned checkout and
store access before resuming just that target. HoBo requires a promoted
preview and the same build in production. An ambiguous response or an
existing delivery record blocks replay. Reconcile the journal with Vercel
before another run.

The result screen retains the in-memory connection until **End session**,
cancellation, revocation, process exit or the original session deadline.
By default HoBo reuses an existing paired sign-in for this project and CI
family. For a fresh sign-in, select **Remember this project’s store sign-in
on this host** during deployment review to allow reuse across restarts.
Leave it unchecked to keep the connection in memory for this session.
When a saved session read fails transiently, the owner host tries up to
three times, including at startup. It discards partial results between
attempts. Expiry, a changed selection or provider rejection stops recovery.
The retry covers only the saved selection read. It cannot repeat a provider
sign-in, approval or deployment.
`test/owner-device.test.ts` gives each saved sign-in behavior its own test. The
write guard syncs every parent directory each time it opens, so one long test
ran out of time on a busy disk.
Set `storePolicy: "ephemeral"` to skip saved pairing lookup for a new process.
Use
`storePolicy: "remember"` on a private, trusted host only with the owner's
permission. The deployment review explains retention. HoBo seals the selected
provider's settings and approved sign-in together using the existing owner
sign-in cache. This is scoped to the canonical project directory, CI family
and current store selection on that host. Use the same private state directory
when starting a new host. A provider can expire or revoke its own sessions.

When the owner has declined any further login requests, set
`storePolicy: "reuse-only"`. A missing saved connection stops the host before
a pairing code is issued. A rejected connection stops delivery without
prompting for credentials. A valid connection still requires browser pairing
and deployment approval. Neither approval nor credentials are saved in browser
storage. Use `hasDeviceStore(cwd)` to check for a readable saved selection
and `forgetDeviceStore(cwd)` to remove it. Removing the saved selection does
not revoke a live connection or provider-issued access. A store selected in
another project or before reselection cannot restore this connection.

For the Bitwarden relay, the private owner dialog checks the existing
GitHub App before deployment. It reads all five entries from the selected
project and defaults to reusing valid entries. HoBo can look up the App ID
from the Yard project and recover the client ID from GitHub. It checks the
signing key, registration, webhook configuration and installation on the
approved repository. An App with runner management access requires
separate confirmation. The OAuth client secret and webhook signing secret
also need a live OAuth exchange and webhook delivery to prove they work.

If the signed App check reports a configuration problem, **Review GitHub
App settings** shows the approved relay’s homepage, webhook, setup URL and
both callback URLs. Copy the values into the corresponding GitHub fields,
keeping unrelated callbacks. Check the setup and callback URLs in GitHub
because the signed App check cannot read those fields. Save changes before
selecting **Recheck App**. Switching tabs keeps the current review open.
HoBo reuses the selected store and checks the same App again.

The dialog checks relay configuration and policy against the installation.
It asks before saving changes. New entries use guarded creation. Only the
signing key, OAuth client secret and webhook secret can be replaced. HoBo
checks the prior values under its write lock and reads back the full set.
External Bitwarden writers do not share this lock. Avoid concurrent edits. If recovery stops partway through, retry with the
same project. HoBo keeps verified entries and requires conflicting values
to be corrected in Bitwarden. Recovery never registers another GitHub App.
A working workload reader and Vercel connection are still required to deploy.

### Confirm a supplied Bitwarden key on a phone

A managed launcher using `@hobo/cli/owner-host` can call
`takeOwnerBitwardenKey` with the owner's existing, single-use sign-in input.
The helper consumes and removes the key fields from that input. Keep the
returned handle on the trusted host and call its `clear()` in a `finally`
block. Never forward the key to a browser, sandbox or deployment.

After matching one phone, call
`preparePhoneOwner(relayDirectory, revision, handle, report)` and await the
returned function to open the encrypted device session. Keep pairing material
inside the approved browser channel. Report only stages and refusal codes.
If a previous store operation is unconfirmed, HoBo stops before asking for
access. Preserve the original journal until the provider receipt can be
verified. A supplied key is single-use. HoBo never retries it.
When you return from Bitwarden after switching apps, the page checks for the
next prompt without submitting your previous answer again.

Review the cloud and use of the supplied key in one form. HoBo submits the
reviewed store and region to the standard store picker and consumes the key
on the host. Neither key field reaches the browser. The host refuses a changed
region or a self-hosted endpoint for a supplied key.

For a new private Bitwarden reader, pass the same kind of handle from the
reader's own launcher to `service.connectAndPair({ ...options, bitwardenKey })`.
Clear it in the launcher's `finally` block even if the service was busy.
Without a local handle, the private review collects both missing fields
together. Remembering the connection requires explicit consent. Use
`service.pair(options)` for a returning owner with a saved session.

Approve only a matching fingerprint in the Bitwarden app. A deployment
still requires a live store session, complete settings, release approval
and a persistent runtime reader.

An ownership check can stop setup after Bitwarden approves the login.
`HOBO_CI_BITWARDEN_OWNERSHIP_UNPROVEN` means HoBo could not identify
a managed collection, project or machine account. Keep any unrelated
resources unchanged. Creating separate managed storage leaves existing
credentials in their original location. Review the destination before
authorizing any writes.

### Owner recovery transitions

When GitHub cannot show an App registration, check the slug and registration
visibility with its owner. A 404 can mean the registration is private. A
permission refusal calls for an access check. If the homepage differs,
verify the intended App before editing its Homepage URL. The wizard shows
the approved relay address and rechecks GitHub after each correction.
These steps preserve the connected store. They never create another App,
request a device grant or replace a signing key. A saved ID and signing key
can still be checked directly against GitHub's authenticated App endpoint.

| State | Event and next action | Safety boundary |
| --- | --- | --- |
| Pair | Accept a current invitation and review revision, targets, retention and optional rotation. | Pairing alone grants no deployment approval. |
| Store | Reuse the scoped connection or choose a store. Retry incorrect inputs in the private form. | An unusable saved connection stays intact. Reuse-only cannot silently switch accounts. |
| Device rate limit | Retry up to twice on the same code, respecting the polling interval and GitHub retry and reset times. | Denial, expiry and cancellation end polling. Ambiguous exchanges require an explicit recovery choice. |
| Discover | Resolve missing identifiers against the approved project and origin. Retry unavailable discovery or correct conflicting identities. | Never overwrite identifiers to force a match. |
| Access | With no usable signing key, authorize on GitHub, then inspect installations and repository visibility. Follow install, permission or suspension guidance and recheck. | A device grant is temporary. Denial and expiry require a fresh request. If GitHub disables Device Flow, HoBo opens signing-key verification immediately. Request a new code after enabling Device Flow in App settings. If an installation or repository read fails temporarily, wait for GitHub to recover or the rate limit to reset. Select **Retry check** to reuse the authorization. After five unsuccessful checks, expiry or a device endpoint error, choose a new grant or signed verification. Denial requires an explicit new request or cancellation. |
| Verify | Check signed App identity, configuration and repository installation. Confirm runner privileges separately. | Retry transport failures. A rejected key prompts for a replacement. Repository access alone cannot approve a save. |
| Repair | Supply only missing, rejected or explicitly selected credentials. Keep previous keys until delivery is verified. | Unsaved values stay in the active operation. Changing a webhook secret affects live traffic immediately. |
| Persist | Approve the named changes. Read back even after a lost write response. Recheck partial writes and choose whether to reload conflicting changes. | Exact readback permits progress. A retry reuses saved entries. Cancellation cannot undo completed writes. |
| Configure | Validate relay origin, policy, token digest, installation, workload reader and placement before dispatch. | If both account entries are saved but fail verification, correct the relay token or access policy in the connected Bitwarden project and select **Recheck access**. HoBo keeps pending inputs and requests approval for missing settings only. Changes to other saved entries require a fresh preflight. Correct missing bindings at the owner host. A new vault sign-in cannot establish workload identity. |
| Deliver | Check the approved checkout and session for each target. Retry only a known pre-dispatch failure on that target. | Preview must be promoted first. Production must report the same build. |
| Reconcile | Inspect the journal after an ambiguous result, rollback or failed grant. | Unknown results and unexpected delivery evidence never authorize replay. |
| Exit | Cancel, expire or lose access at any step. Reopen the saved store on a new approved request. | Stop further actions. Reconcile any in-flight delivery before retrying. |

The host reports an `OwnerDeviceFailure` with a stable `code` when an
owner operation cannot proceed. A busy profile permits at most three
read attempts. Corrupt, expired, or inaccessible saved sign-ins stop the
operation and leave the record in place. A provider refusal never triggers a
second sign-in during recovery.

When a pairing response is lost, the browser can retrieve the same encrypted
reply only while that handshake is unacknowledged. A second identical
handshake submission requires a transport failure followed by a negative
lookup. A later interruption uses the current ticket and a fresh browser key
to check progress without resending the previous form. The ticket rotates
without extending the session deadline. If delivery is uncertain, check the
delivery journal. HoBo does not automatically retry that deployment.

### Reuse Bitwarden for Vercel relay delivery

When the paired Bitwarden workflow promotes the preview build, the first
production `/readyz` check allows up to 30 seconds for the owner reader to
wake. The delivery deadline still applies. Later readiness checks and all
`/healthz` checks keep their usual five-second limit. Every required
observation must pass.

Before reading the monitoring token, HoBo verifies the production commit and
checks `/readyz` without credentials. This check has its own 30-second limit
so a sleeping reader can wake before the 15-second MCP check begins.
HoBo confirms the commit again before sending the token. It then initializes
MCP, checks the GitHub Actions engine, reads one event page
and resumes from its cursor. It checks the commit again before reporting
success. The saved relay account token must have only
`policy:read` for the verified account and include the approved installation.
HoBo keeps the token on the owner side and sends it only to the production
relay. Preview never receives it.

If the deployment succeeds but access cannot be confirmed, **Recheck MCP**
repeats only these reads. The same store session must still be active. Correct
the reported configuration or restore the checkout before retrying. Ending
the check leaves the promotion in place and MCP access unverified. Independent
delivery runs these checks only with an approved monitoring connection.
The original store operation stays on hold.

On Linux, install the [persistent owner service](platform/owner-host/README.md) to keep the private MCP session and reader together across terminal disconnects. The service restores compatible saved access without prompting and checks the completed production receipt before serving configuration.

A trusted, continuously running owner host can use one CI session for
deployment and runtime reads. Keep the existing private MCP transport and
mount only the read handler on a stable HTTPS origin. The operator supplies
the origin and Vercel project metadata through trusted host configuration.
Never take those values from a tool request.

```ts
import { composeHoboMcp } from "@hobo/cli/owner-host";

const owner = composeHoboMcp({
  projectDir: relayDirectory,
  output: privateTransportOutput,
  remote: true,
  bitwardenRelay: {
    kind: "bitwarden-oidc",
    endpoint: readerOrigin,
    vercelTeamId, vercelTeamSlug, vercelProjectId, vercelProjectName,
    environment: "production",
  },
});
if (!owner.bitwardenRelay) throw new Error("Missing relay reader");
router.get("/v1/hobo/relay-config", owner.bitwardenRelay);
```

Pass the original Fetch Request with the canonical public URL. Disable
caching and request and response logging on this route. Use one process
for this route and the private MCP server and session. Select Bitwarden
through the existing owner flow. The host uses that selection for the
canonical relay project only. A missing binding uses the supplied metadata
without a vault write. A conflicting Bitwarden entry or an access failure
blocks delivery. Use separate owner access to isolate CI from CD.

Repository operator scripts reuse the owner session through the
`owner-store-session`, `cd-release-session` and `ci-github-app` entries, named
in the root `package.json` import map. Build the CLI before running them.

An application that maintains its own approved local containers, such as the
[Nod example](../../examples/nod/README.md), can use the
`local-container-maintenance` entry. It checks the recorded approval, signs in to
the owner store, and gives access to maintenance keys of its own. It refuses
the names of the deployment's credentials. Work inside `exclusive` keeps
`hobo up` and `hobo down` for the same project waiting, for up to 45 seconds,
until it ends. `approved` reads the recorded approval again, so a long-running
application follows later approvals. Opening it, `approved`, `key`, `savedKey`, `restore` and
`exclusive` are refused while the project is signed in as an account that does not
own the local deployment. Call `close` to sign out.

`savedKey` reads the maintenance key that a backup of another installation names.
`restore` puts such a backup into an empty project. It refuses a project that has
containers or volumes, or whose owner entries hold other data keys. Then it runs
the application's `load`, saves the backup's data keys under the new project and
creates a new access credential, so the original one is not accepted. If `load`
fails, `restore` removes the containers, networks and volumes of that project.
After an interruption, or if the owner store does not confirm an entry, `hobo up`
refuses to start until the restore is repeated. `restore` holds `exclusive`
itself, so do not call one inside the other. A Bindle without saved credentials
cannot be restored this way.

`restore` also records the new copy in the owner store as
`HOBO_<ID>_ACTIVE_COPY`. From then on `hobo up` starts only the newest copy, so
two copies cannot both run scheduled work. The record does not stop services
that are already running, and the control page can still resume a paused copy.
Stop every earlier copy with `hobo down` before you restore.

Run the prebuilt preview and promote the same receipt through this session.
A staged deployment cannot read production configuration. Promotion
authorizes its ID and verifies the production origin before retiring the
previous grant. A failed promotion revokes the candidate. For an uncertain
result inspect the journal and the active Vercel deployment before retrying.
A replacement preview can supersede a stranded, unauthorized preview.

Call `await owner.close()` when ending the session. This stops runtime
reads. Expiry, a change of vault or process loss also requires a fresh
qualification. Keep the reader available throughout production service.
Transient pairing pages and delegated CD processes cannot host it. See
[reader requirements](../relay/CONFIG-SERVICE.md#bitwarden-through-an-owner-operated-reader).

Its Vitest configs import the shared settings from the root `vitest.config.ts`
or `vitest.core.config.ts`, never from the repository's `scripts/` through `../`.
The isolated CLI project sets `typecheck.checker` to `tsrs` so Vitest runs the same
checker as the CLI typecheck script for both `.test-d.ts` files.

## Shared test fixtures

The Vitest and ci-parity suites that start git import
[`isolated-git-environment`](../../test/setup/isolated-git-environment.ts) first, so a
`GIT_DIR` inherited from a Git hook cannot send their `git init`, `git config` or
`git commit` to the checkout being committed.
`test/support/restore-process-state.ts` puts the environment back and removes signal
listeners left by earlier files before each file,
so it imports that module before it takes its baseline.

Tests take the synthetic 1Password service-account token from
`@hobo/ci-cli/testing/onepassword-service-account` and the stub Infisical server
from `@hobo/secrets-claim-adapters/testing/stub-infisical`, both declared
dependencies, never through a relative path into another package. The release
build test takes its GitHub and npm fixtures from `@hobo/cloud-github/testing`
and `@hobo/cloud-npm/testing`.

The relay delivery test advances fake timers past the wait budget, and the CD telemetry tests check both that a configured endpoint receives metrics and that nothing is sent without one.

## Reuse connections from an agent host

An embedding host can pass `providerHost` to `serveHoboMcpOn` from
`@hobo/cli/owner-host`. A persistent host can pass the same registry as
the fifth argument to `startOwnerService(projectDir, bindingFile, runtime,
state, providerHost)`. Its canonical project directory must match the
owner service. Each private control client negotiates form support on
connect and approves each use. Disconnecting a client on a registry-backed
control socket signals cancellation to its pending requests, including
provider discovery. Providers should honor the abort signal promptly so
the next client can connect. The HTTPS reader and the separate device
pairing flow retain their existing Bitwarden requirements.
Use `registeredProviders(relayDirectory, registrations)`
to scope offers to a canonical project directory, Yard provider, project,
repository and environment. Each registration contains a `target` and an
`offer`. Standard MCP does not expose a list of sibling servers. The host
maps its trusted clients to these ports. Tool arguments cannot register a
connection. Unmodified hosts keep the native flow.

For relay `can-deploy`, `ci deploy` and the preview delivery in `ci up`,
HoBo asks the owner which available connection it may inspect. The host's
`discover` must only list metadata. Its `probe` must use read-only checks
to verify the account, repository, environment, immutable project and team
IDs and operation permissions. Return no identity on a mismatch. Use a
non-secret revision that changes on reconnect or permission changes.
The second form confirms that identity and the effects of this call.
A preview may update production settings. A production delivery may
switch traffic to the build and roll back if verification fails.
A host registered for another directory or with no matching offers
leaves native repository and project overrides in place.
Only then may `bind` supply the approved operation. Honor the abort signal
and scope each operation to that identity. Use public labels and sanitized
errors. Never include credentials in labels, forms, logs or tool results.

- A store offer supplies the existing runtime binding operations. Register
  deployment credentials separately, even if they use the same store.
- A GitHub offer checks the repository and installation with the selected
  account. It cannot mint the App's private key or satisfy runtime signing.
- A Vercel deployment offer supplies a scoped client and build and provisioning
  runners. Read-only project access alone cannot deliver a release.
  Alternatively, `vercelCredentialOffer` adapts a trusted credential resolver
  with an explicit account, team, project ID and revision callback. HoBo
  checks the project through that credential. It never scans the environment
  for tokens.

Choose `native` independently for each role to use the existing owner
session. A decline, changed identity or failed target check ends this attempt
without switching credentials. Retry with a different connection. If a write
might already have succeeded, reconcile the delivery journal first.
Other Bindles do not acquire a Vercel requirement.
