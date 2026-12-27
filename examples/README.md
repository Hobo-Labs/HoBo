# HoBo examples

Run commands from the repository root after [installing HoBo](../README.md#quickstart).
Start with a page you can open in a browser or pick a test that exercises
one part of the system. For smaller snippets, see [reusable patterns](../packages/internal/core/patterns/README.md).

## Run an app

- [**Hello, Bo**](hello-bindle/README.md) — follow a greeting from a public
  web page to a private API. Run `pnpm hobo dev --serve --cwd examples/hello-bindle`
  and open `/?name=Bo` on the printed URL.
- [**Browser examples**](try-site/README.md) — try **Nod** and the Welcome page
  on the [Examples page](https://hobo-labs.github.io/HoBo/examples/#nod).
- [**Route checkout by budget**](try-site/README.md#route-checkout-by-budget)
  — with Docker running, try the [three-request demo](../README.md#quickstart)
  and see why the final request stops at the gateway.

## Walk through a complete sample

Each sample runs on your machine with synthetic data. None uses a live
provider, payment, email or cloud account. Each README covers setup time, reset
and stop steps, source and limitations.

| Sample | What you’ll see | Execution mode |
| --- | --- | --- |
| [Storefront](multi-cloud-shop/README.md) | List products and queue a fake order. A retry keeps one order. | Local fixture |
| [SaaS starter](saas-starter/README.md) | Sign in as a fixture user and save a private record. A second user can’t read it. | Local fixture |
| [Durable agent](durable-agent/README.md) | A workflow resumes after an interruption and its tool runs once. | Tests only, no standalone Bindle |

Start the SaaS starter with `pnpm hobo dev --serve --cwd examples/saas-starter`.
Run the agent tests with `pnpm --filter @hobo/example-durable-agent test`.

Keep the storefront and starter on the default `local` component host. They hold
orders, sessions and records in memory, and the `wasm` host starts each private
API request with empty memory.

## Contribute an app

Anyone can offer an app for the Examples page. You write two things: the app's
folder and one listing file. Nothing is generated.

1. Clone the repository with its submodules, then build what the checks use.
   You need Git, [Node.js 24 and pnpm 12.30.1](../docs/development/mise.md).

   ```sh
   git clone --recurse-submodules https://github.com/Hobo-Labs/HoBo.git
   cd HoBo
   pnpm install --frozen-lockfile
   pnpm exec turbo run build --filter=@hobo/cli --filter=@hobo/site^...
   ```

2. Copy the starter. The folder name is your app's ID, such as `my-app`.

   ```sh
   mkdir -p examples/try-site/community
   cp -R examples/try-site/community-starter examples/try-site/community/my-app
   ```

3. Put your app in `my-app/app`, then change every line of
   `my-app/listing.json`. The [format](../packages/internal/manifest/contribution/README.md)
   explains each field.
4. Check it. Each problem names the file and the field.

   ```sh
   pnpm --filter @hobo/site examples:validate
   ```

5. Try it. HoBo prints the app's address.

   ```sh
   pnpm hobo up --cwd examples/try-site/community/my-app/app
   ```

   Do your own first steps, then remove it:

   ```sh
   pnpm hobo down --cwd examples/try-site/community/my-app/app
   ```

6. Commit your folder and open a pull request. Say what you tried and what
   happened. The commit runs this repository's own checks on your files. They
   refuse code comments, so put explanations in a README.

These checks only read your files. They never start your app or run its scripts.
Your app appears under **Community apps** as **Not verified by HoBo**. Nothing
in your pull request can change that label, and the checks refuse a test run
that you send with your app.

### Review a contributed app

Read the files before you start the app. Starting it runs the contributor's code.

- [ ] The pull request changes only this app's folder.
- [ ] The title, outcome and steps say what the app does. Nothing suggests that
      HoBo made it, tested it or endorses it.
- [ ] The app's files do only what the listing says. Look for calls to other
      services, trackers and minified code you can't read.
- [ ] `data` names everything the app stores or sends.
- [ ] Every secret the app needs is in `credentials` or `generatedSecrets`.
- [ ] `notices` names the license of the app and of everything it includes, and
      each link opens.
- [ ] `support` opens a page where people can get help.
- [ ] The app starts, passes its health check and does its first steps. After
      `hobo down`, its address stops answering and only what `keeps` lists is left.
- [ ] A second start after that works too.

## Compare deployment recipes

The [checkout, SQL API and leaderboard](try-site/README.md#compare-developer-recipes)
run on your computer without a provider account. Each one shows its expected
answers, one failure with its fix, what it costs and how to delete what it made.

| App | What you’ll see | Execution mode |
| --- | --- | --- |
| Checkout | Two hosts answer, then a request over budget is refused. | Local fixture |
| SQL API | Create a record and read it back. | Local fixture, or a local database in Docker |
| Leaderboard | Two players take turns in first place. | Local fixture, or a local store in Docker |

## Explore through tests

| Example | What to look for |
| --- | --- |
| [Self-hosted Yard](self-host-yard/README.md) | The control plane runs in-process with a SQLite event log. |
| [Runner balancing](ci-runner-balancing/README.md) | The dispatcher compares available credits and billable cost. |
| [Research connector](firecrawl-research/README.md) | See how an app declares an external service. Live calls need a Station-issued connection token. |

Each example’s README explains its requirements and what the tests cover.

## Examples page catalog

`examples/try-site/apps/<id>/` holds the source for the Welcome page on the
public Examples page. The flagship **Nod** example lives under `examples/nod/`
and loads from the site's examples workload. Each app owns its display metadata, sparse budget policy, provider-specific
Yard/Junction topology, executable runtime descriptor, and real
`@hobo/bindles` source. The site build parses those files and emits a static
catalog; the browser never relies on repository directory listing.

To add an app, copy one existing app folder, choose a unique DNS-safe id, keep
the runtime descriptor and Bindle declaration aligned, and add its acceptance
case to the `try-site` package tests. Policies are sparse and merge in this
order: Home Station defaults, app policy, then deployment policy. `maxReplicas`
limits live Environment Stations; `maxConcurrent` only limits bootstrap work.
Every Yard names one provider. Multi-provider deployments list multiple Yards
and compose them through the example's Junction.

**Run app** opens the app in the reader’s browser and publishes a copy to each
ready target. Netlify needs no account. Vercel needs the reader’s access token,
and Cloudflare needs the desktop companion. **Edit rules** changes where copies
go, and **Keep it on this device** blocks every cloud. When a target fails,
HoBo reports it and routes around it. The
[site README](../apps/site/README.md#running-and-claiming-apps) describes the
targets and claim links.

The browser copy uses the WIT runtime that ships with the Pages deploy.
`scripts/release/deploy-site.mts` refuses to publish without it, and
`examples:verify-dist` drives the built site before each publish. No token,
claim URL or account-level credential belongs in app metadata, generated
catalogs or terminal output. Access tokens stay in the tab until it reloads.

## Conventions

- Package name `@hobo/example-<name>`, private, ESM, scripts `test`,
  `typecheck`, `lint` (see [`hello-bindle/package.json`](./hello-bindle/package.json)).
- All `.proto`/`.cue` live under the package-local `data-models/` only; every
  proto message carries a matching CUE `#Type:` constraint; generated output
  is checked in under `src/_generated/` (`buf generate data-models --template
  ../../buf.gen.yaml -o src/_generated`).
- Service boundaries ship executable PACT contracts. New examples generate
  theirs from consumer tests in `test/contracts/<name>.pact.test.ts`. Older
  ones replay a file under `contracts/pacts/`.
- `npm run architecture:guard` must pass for any example change.
