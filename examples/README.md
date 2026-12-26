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
