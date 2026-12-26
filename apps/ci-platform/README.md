# HoBo CI platform

The platform SDK declares a Station with the HoBo fleet, connected machines,
GitHub and all 24 [RelayRunner hosted providers](https://relayrunner.dev/docs/runners/hosted).
The [v1 workflow](https://github.com/relayrunner/actions/blob/v1/.github/workflows/relay.yml)
supplies the reference inputs. Run these commands from the repository root
to print the default order and integration declarations and test the app.

```sh
pnpm exec turbo run build --filter=@hobo/ci-platform
node apps/ci-platform/dist/cli.js
pnpm --filter @hobo/ci-platform test
```

The [Station contract test](test/contracts/defaults.pact.test.ts) compares the
exported runner order and integrations with the defaults that GitHub Actions
expects. Generate Pact files during the test and keep them out of Git. A
change to a `*.pact.json` file anywhere in the repository selects the
architecture guard, including changes under docs.

## Configure runners across sessions

Open `/ci/providers` on your relay, or list your saved integrations and the
dashboard URL from a terminal.

```sh
hobo ci providers --relay https://ci.example.org
hobo ci connect namespace --org acme --runs-on namespace-profile-build --relay https://ci.example.org
hobo ci route --hosted --repo acme/demo --relay https://ci.example.org
```

1. Sign in with the hosted relay's GitHub owner flow. On a relay running
   `hobo ci serve`, run the pairing command shown on the page in an authenticated
   terminal within two minutes. Only pair a browser you opened yourself. The
   browser session lasts 15 minutes. Signing out leaves account settings intact.
2. Select a provider and follow its installation link or device instructions.
   Grant the vendor access to the intended repositories. Enter the runner
   labels and optionally restrict them to one GitHub organization. For a
   secret reference use an owner store name such as `owner://DEPOT_TOKEN`.
   Keep credentials in the owner store.
3. Choose a connected repository and check GitHub runners if the HoBo App has
   access. The check compares labels on the first 100 runners with your choices.
   On-demand runners may only be online during jobs. This check cannot confirm
   an installation, billing status or future capacity.
4. On the hosted relay, select the connected repositories that can bill
   this provider. Choose supported labels, set priority and enable the
   integration. New CLI integrations start paused. For public repositories
   explicitly opt in and check vendor permissions. **Check repository eligibility**
   reads GitHub's current repository visibility and owner type.
5. Expand **Use hosted providers in GitHub Actions** and copy the workflow.
   Add the route job once and give the build job `needs: route` and
   `runs-on: ${{ needs.route.outputs.runner }}`. Keep any existing dependencies
   and grant the build only the permissions it needs. The example build is a
   smoke test. Replace it with your steps. GitHub cannot retarget an already
   queued `runs-on: hobo` job. Those jobs retain the isolated execution path.

### Direct hosted routing

The route job uses GitHub’s Ubuntu runner and can consume Actions minutes.
It presents a short-lived GitHub Actions OIDC token to
`POST /ci/providers/route` with that endpoint's full HTTPS URL as audience.
The relay verifies the repository, installation binding, active run, event,
attempt and head repository through the HoBo App. Pushes, manual dispatches
and same-repository pull requests are supported. Forks are refused.

The lowest priority number wins, with integration ID breaking ties.
The relay returns the first permitted label for that platform. To constrain a
job, set `PLATFORM` to `linux-x64`, `linux-arm64`, `windows-x64` or
`macos-arm64` in the route step. Optional `HOBO_PROVIDER` and `HOBO_LABEL`
restrict the result to a saved provider and label. RunsOn expands the saved
type with the verified run ID. A missing match stops the job. Each new
workflow run reads current settings. This path needs no bridge offer or
committed project order. It does not send a nested runner or relay credentials
to the selected host.

GitHub schedules the build directly through the installed provider App.
**The provider bills your account.** Set budgets, concurrency and plan limits
there. HoBo's bridge reservation and cost limits do not apply. The relay
does not synchronize vendor invoices, balance, installation or capacity.
A provider that accepts a label but lacks credit or capacity can leave work
queued. The CLI's `route --hosted` preview uses GitHub repository metadata,
run ID 1 and no actor. It skips user-restricted public Boat routes.

### Repository eligibility and provider settings

This table describes the defaults HoBo enforces. Public jobs always require
the owner's opt-in in HoBo. The [RelayRunner routing guide](https://relayrunner.dev/docs/runners/hosted)
supplies the baseline where vendors do not state restrictions. Plan availability
and App permissions may further restrict a repository.

| Provider | Repository visibility | GitHub ownership and setup |
|---|---|---|
| [Blacksmith](https://docs.blacksmith.sh/blacksmith-administration/github-app) | Private or public | Organization. Choose vCPUs and Ubuntu release. |
| [Depot](https://depot.dev/docs/github-actions/overview) | Private or opted-in public | Organization. Connect Actions in Depot. Project OIDC is for builds. |
| [Namespace](https://namespace.so/docs) | Private or public | Select a sized nscloud label or a named runner profile. |
| [WarpBuild](https://docs.warpbuild.com) | Private or public | Select Ubuntu x64 or ARM64, Windows x64 or macOS ARM64 and a supported size. |
| [Ubicloud](https://www.ubicloud.com/docs/github-actions-integration/quickstart) | Private or public | Connect the project and choose a standard size. |
| [Boat](https://docs.boat.dev/ci) | Private or opted-in public | Use `boat ci connect`. Set public access in Boat and mirror its user list. Both the original and triggering actors must qualify. |
| [RunsOn](https://runs-on.com/docs/) | Private or public | Deploy in AWS and select the Linux runner type. |
| [StarSling](https://docs.starsling.dev) | Private or public | Organization. Pin a version and CPU count. |
| [Monk CI](https://monkci.com/docs) | Private or public | Organization. Use a sized Ubuntu label. |
| [Runloft](https://runloft.dev/docs/) | Private or public | Choose Ubuntu 24.04 or its `-4cpu` variant. |
| [Latchkey](https://latchkey.dev/documentation) | Private or public | Organization. Confirm repository access and spend limit. |
| [BerryBox](https://docs.berrybox.io) | Private only | Organization. Enable the selected size in team settings. |
| [Celesto](https://celesto.ai/docs/ci) | Private or public | Select the machine size for your funded workspace. |
| [InstaBox](https://instabox.sh/docs/use-cases/ci) | Private or public | Select a plan-supported size, Linux snapshot suffix or macOS label. |
| [Lizard](https://lizard.build/ci) | Private or public | Organization by default. Personal repositories require a separate Personal Runners installation and acknowledgement. |
| [Groundbox](https://groundbox.dev/docs/ci) | Private or public | Select standard, flex, Arm, Windows or macOS labels. |
| [Checklane](https://checklane.sh/docs) | Private or public | Choose the account default or fixed size and Ubuntu suffix. |
| [Avrea](https://docs.avrea.com/runners/) | Private or public | Choose CPU and memory labels, Arm, Windows or macOS. |
| [Luxor](https://luxor.ai/docs/runners/quickstart) | Private or public | Choose Linux or Apple silicon labels available on your plan. |
| [FlameWill](https://flamewill.com/docs/) | Private or public | Organization. Use Linux Arm and prepaid credit. |
| [Homemade](https://docs.homemade.dev/ci-runners) | Private or public | Organization. Choose a plan-supported Linux size. |
| [Jog](https://usejog.com/docs/runners/) | Private or opted-in public | Select standard or Max. HoBo requires fresh repository, credit and size checks. For a public run, verify writer permissions for this attempt and allow public access in the organization runner group. |
| [Heaven](https://heaven.dev/docs/github-actions-runners) | Private only | Approve repository spending in a funded project and copy the size label. |
| [Tuist](https://tuist.dev/en/docs/guides/features/runners/ci-providers/github-actions) | Private or public | Organization. Connect a project and select Linux or macOS. For a custom profile, save its tuist- label and platform. |

Pausing an integration removes its labels from consideration. Disconnecting
blocks new jobs on that provider for the account until it is configured again.
Uninstall the vendor's GitHub App separately to revoke its repository access.
Previously provisioned providers keep their existing behavior until managed.

### Relay storage

The relay derives the account from the authenticated principal. Users of the
same account share settings. The account must exist and grant `policy:read`
to view and additionally `policy:write` to edit. Clients read
`GET /ci/accounts/self/runner-integrations` and return its ETag in `If-Match`
on PUT. The revision belongs to the relay origin and account that issued it.
Reload after switching accounts or receiving a conflict.

The [formal verification report](../../.agents/skills/verify-ci-provider-routing/VERIFY.md)
gives the routing and session invariants, reproducible checks, counterexamples
and limits of the local proof.

Keep the SQLite database of `hobo ci serve` on durable storage. The hosted
stateless relay requires a private Vercel Blob store bound through
`BLOB_STORE_ID` with read and write access. Each relay origin and account has
a separate record. Missing storage prevents saving. The hosted relay uses direct routing for third-party runners. Its isolated-only policy for nested runners stays in effect.

## Optional bridge for trusted self-hosted relays

Use the [trusted private repository relay](../../packages/internal/providers/ci/gh-actions/README.md).
Each adapter validates its provider's label and uses GitHub Actions to start
the host. The relay reserves budget, verifies the host identity, registers a
single-use runner and reconciles usage when the job finishes.

1. Run `hobo ci connect namespace --dry-run` with the desired provider key.
   Complete that provider's installation for the repository. Confirm the
   chosen Linux label is available on the connected account.
2. Configure the relay's `HOBO_CI_CONFIG` with the provider account IDs,
   labels, concurrency, budgets and dated usage and price evidence. The
   [example](../../packages/internal/providers/ci/gh-actions/examples/config.json)
   starts disabled. Enable and acknowledge only provisioned bridge offers.
   Use separate accounts for FlameWill (arm64) and the x64 providers.
3. Generate the project policy from that same configuration. Replace the
   example path, account ID and relay URL with the operator's values.

```sh
node apps/ci-platform/dist/cli.js --relay-config /path/to/relay.json \
  --account team --relay-origin https://ci.example.org > ci.project.json
```

Review the output before merging it into `.hobo/ci.json`. The app preserves
disabled offers and only includes enabled providers in the routing order.
Keep the relay configuration private. The project refers to accounts by ID.

Install and pin the current host workflow and bootstrap through relay setup,
activate the repository connection and select `runs-on: hobo` in a trusted
job. RunsOn uses an offer label such as `runs-on-2cpu-linux-x64`. The host
workflow expands it to `runs-on=<workflow run ID>/runner=2cpu-linux-x64`,
which the relay checks against the actual host run. FlameWill requires the
arm64-capable bootstrap. The existing RelayRunner workflows remain independent.
