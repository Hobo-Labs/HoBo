---
layout: ../../layouts/Docs.astro
title: Getting started
description: "Try an app in your browser, set up Nod, understand the cost, reconnect a model, recover or delete your data, or build your first app."
---

# Getting started

Start with the app you want to use. Each task lists what you need, what to
expect, what to do if it fails and where to go next.

- [Try an app in your browser](#try-an-app-in-your-browser)
- [Set up Nod on a computer you control](#set-up-nod-on-a-computer-you-control)
- [Understand what you could pay](#understand-what-you-could-pay)
- [Reconnect a model](#reconnect-a-model)
- [Recover or stop Nod](#recover-or-stop-nod)
- [Delete Nod](#delete-nod)
- [Hand over a production app](#hand-over-a-production-app)

Writing your own app? [Launch a website you already built](#launch-a-website-you-already-built)
or [build a local example](#build-a-local-example).

## Try an app in your browser

- **You need:** a browser with JavaScript and WebAssembly enabled. No account.

1. [Open Nod on the examples page](/HoBo/examples/#nod).
2. Select **Edit rules**, choose **Keep it on this device** and select
   **Apply rules**. The default rule also publishes a public Netlify copy.
3. Select **Run app**. When Nod opens, ask it to draft a short message.

- **Expect:** a draft in the same tab. Nothing is published. The first start
  downloads about 300 MB and can take a few minutes.
- **If it fails:** read the message beside the button and reload to try again.
  If **This browser** says **Unsupported**, this device can’t run the app.
  Try another app.
- **Next:** [follow your first use of Nod](/HoBo/guide/nod/) from this example
  to removal, or [compare places to run an app](/HoBo/guide/).

## Set up Nod on a computer you control

[Try Nod](/HoBo/examples/?rule=private#nod) in your browser first. This link
keeps the app on your device, so **Run app** publishes nothing. The local
edition keeps running on your own machine.

- **You need:** a single-owner Linux amd64 host with Docker Compose, and an
  owner store for its sign-in entries. The
  [local Nod setup](https://github.com/Hobo-Labs/HoBo/tree/main/examples/nod#start-the-assistant)
  lists the memory, disk and tools.

[Your first use of Nod](/HoBo/guide/nod/) has every step from setup to removal,
with the terminal commands. It says which steps were checked, when and how.

- **Expect:** a reply through the local model. The first one can take several
  minutes. Reload the page and check that the conversation is still there.
- **If it fails:** repeat `hobo doctor` from the setup and correct what it
  reports. If sign-in or the model fails, follow the
  [recovery steps](#recover-or-stop-nod) before retrying.
- **Next:** [learn how to pause and recover it](#recover-or-stop-nod).

## Understand what you could pay

- **You need:** the app you chose and the place you plan to run it.

The [browser examples](/HoBo/examples/) use this device and require no
hosting account. For Nod, write down the host, storage, backup and model
costs before choosing where to run it. Use the costs and limits for your
actual host and model.

- **Expect:** a price and a limit for each of the four. The local model has
  no usage charge.
- **If it fails:** when a price, spending limit or credit expiration is
  unknown, ask the provider or use the local model before approving any paid
  option.
- **Next:** [set up Nod](#set-up-nod-on-a-computer-you-control), or read the
  [model choices](https://github.com/Hobo-Labs/HoBo/tree/main/examples/nod#choose-a-model-before-buying-hosting)
  before paying for one.

## Reconnect a model

Nod in your browser clears provider keys when you reload the tab. The local
edition uses only the model on its host.

- **You need:** the tab or project directory where Nod runs, and your own
  provider key if you were using one.

**In your browser,**

1. Open [Nod](/HoBo/examples/?rule=private#nod). Under **HoBo AI**, select the
   provider and add your key again.
2. Choose a model and select **Use model**. To go without a key, leave a free
   model or **This browser** turned on.
3. Select **Run app** and wait for Nod to open.

**In the local edition,** run `hobo down` and then `hobo up` in the original
project directory. Your conversations stay in its volumes.

- **Expect:** a reply to a short question. In your browser, the status line
  names the model provider that answered.
- **If it fails:** if the browser says **No model could answer**, turn on
  another provider and ask again. In the local edition, repeat the
  [preparation and readiness steps](https://github.com/Hobo-Labs/HoBo/tree/main/examples/nod#start-the-assistant).
- **Next:** [check what the model could cost](#understand-what-you-could-pay)
  if you changed providers.

## Recover or stop Nod

- **You need:** the original project directory, HoBo home and owner store of
  the local edition.

Run `hobo down` to pause and `hobo up` to resume. The volumes retain your
data while paused. If sign-in entries are missing, reconnect the original
owner store and recover them from its history.

- **Expect:** Nod opens with your earlier conversations after you sign in.
- **If it fails:** from the HoBo checkout, run `node examples/nod/src/status.mts`
  and follow the action it prints. Keep the volumes and owner entries until
  Nod opens again.
- **Next:** while Nod runs, [make a backup](/HoBo/guide/nod/#export). Nod pauses
  for a moment and starts again by itself. Keep the original owner entries.

## Delete Nod

Deleting removes conversations and files for good.

- **You need:** a tested [backup](/HoBo/guide/nod/#export) of anything you want
  to keep.

**In your browser,**

1. If you published a copy, open its private claim link and delete the copy
   at that provider. Clearing site data removes the link but leaves the copy
   online.
2. Select **Routing** and **Close app**.
3. Clear this site’s data in the browser settings. This also clears other
   HoBo examples and their claim links.

**In the local edition,**

1. In the original project directory, run `hobo down --delete --what-if`. Read
   what would be deleted and what would stay.
2. Run `hobo down --delete` in your own terminal and type the phrase it shows.

- **Expect:** the browser copy starts with an empty history. In the local
  edition, HoBo says that nothing is left to delete.
- **If it fails:** when HoBo says that the deletion is not finished, run the
  same command again. It deletes only what is left.
- **Next:** read the list of what stays, such as backups and secret store
  entries. Check for host charges and separate model billing too. Deleting Nod
  doesn’t cancel them.

## Hand over a production app

- **You need:** a new owner who accepts the host, billing and owner store,
  and a backup you can restore.

1. Record who owns the host, billing and owner store.
2. Work through the [production checklist](/HoBo/operations/readiness/) for
   this release.
3. Restore the backup somewhere separate and check the data.
4. Agree on a recovery contact and give the owner the recovery instructions.
5. Share access through the owner store.

- **Expect:** the new owner can sign in, see the charges and restore the
  backup without your help.
- **If it fails:** keep ownership and leave the unverified step unchecked.
  Fix it before you switch traffic.
- **Next:** remove your own access once the owner confirms theirs.

## Launch a website you already built

- **You need:** a folder with index.html and public assets, and the
  [CLI set up](#prerequisites). Keep server code, secrets, links and project
  configuration outside the folder.

1. From the HoBo checkout, run
   `pnpm --silent hobo up --cwd ./dist --what-if --json` with your static
   output in `./dist`. Check the file count.
2. Remove `--what-if` to start the site.

- **Expect:** your site at `data.primaryUrl` on that computer. It stays local.
- **If it fails:** check the path and use a fresh export without hidden files
  or links. Repeat the preview before you start again.
- **Next:** run `pnpm --silent hobo down --cwd ./dist` to stop it. To launch
  from a checkout or retained release instead, [prepare your first deployment](/HoBo/launch/).
  Review the target and cost with the owner before delivering to a
  configured Yard.

## Build a local example

Run a web page that calls a private API, then follow the line that connects
the two services.

- **You need:** the tools in [Prerequisites](#prerequisites).
- **Expect:** a page that says **howdy, world**.
- **If it fails:** use the fixes listed under [Run the example](#run-the-example).
- **Next:** [follow the greeting](#follow-the-greeting) through the code.

### Prerequisites

Use Git, Node.js 24 and pnpm 12.30.1. HoBo is pre-release. Work from a
Git clone with submodules. **Do not run `npx hobo`.** It runs a different
package. The root command `pnpm hobo` uses the `@hobo/cli` workspace CLI.
This example needs no cloud account.

### Run the example

Installation configures Git hooks. The first `pnpm hobo` invocation builds
the CLI and the Hono adapter if the binary is missing.

```sh
git clone --recurse-submodules https://github.com/Hobo-Labs/HoBo.git
cd HoBo
pnpm install --frozen-lockfile
pnpm hobo dev --serve --cwd examples/hello-bindle
```

Open the URL printed after `listening on`. The page says **howdy, world**.
Add `?name=Bo` to that URL. The greeting should change to **howdy, Bo**.

- **Missing `external/ts-autocode`?** Run `pnpm run pins:fetch ts-autocode`
  in your clone and repeat the install.
- **Port in use?** Add `--port 4100` to the last command.
- **Running in CI?** Replace `--serve` with `--once` to probe the page
  and exit. A successful probe prints `-> 200`.

### Follow the greeting

Open `examples/hello-bindle/src/bindle.ts`. This [Bindle](/HoBo/primitives/bindles/)
describes the two services and the connection between them.

```ts
import { bindle, env } from "@hobo/bindles";
import { honoEntrypoint } from "@hobo/bindles-hono";

import { app as api } from "./api.js";
import { app as web } from "./webapp.js";

const campEnv = env({ GREETING_PREFIX: "howdy", APP_TITLE: "howdy" });

export default bindle("hello-bindle", (b) => {
  const a = b.api(honoEntrypoint(api)).with(campEnv);
  const w = b.web(honoEntrypoint(web)).with(campEnv).dependsOn(a);
  return { api: a, web: w };
});
```

1. The web handler in `src/webapp.ts` reads `APP_TITLE` for the heading.
2. The call to `.dependsOn(a)` declares that the page needs the API. The
   local [Camp](/HoBo/primitives/camps/) supplies its address in
   `services__api__http__0`.
3. The page calls `/hello?name=Bo` on that address. The API in `src/api.ts`
   reads `GREETING_PREFIX` and sends back the greeting.

**Try a sailor’s greeting.** Press Ctrl+C, change only `GREETING_PREFIX`
to `"ahoy"` and restart the last command. Reload `/?name=Bo`. The heading
stays **howdy** while the greeting changes to **ahoy, Bo**. Restore
`"howdy"` before running the example’s tests.

## Choose a host

- **You need:** Docker running and the [local example’s setup](#prerequisites).

The local [Yard](/HoBo/primitives/yards/) hosts both services for this run.
You can leave their application code alone when changing how the host
supplies an address or a resource. A live cloud deployment requires
provider configuration and credentials.

To try two providers with one route, start Docker and run the
[checkout demo](https://github.com/Hobo-Labs/HoBo#quickstart) from the repo root.
The demo downloads local emulator images on first use.

```sh
pnpm -C examples/try-site routing:demo
```

The demo sends three requests to the same URL. It removes its deployments on
exit. The shared `alchemy-floci` container can stay running.

- **Expect:** the Worker takes over from Lambda when the credit expires. At
  the lowest cap, the result is `503 budget-exhausted`.
- **If it fails:** when a deployment shows `unavailable`, run `docker ps` and
  read `docker logs` for the emulator. Free disk space if it reports none left.
- **Next:** check [provider support](/HoBo/guide/status/#what-runs-today)
  before planning a live deployment.

## Where to next

- [Explore the CLI](/HoBo/guide/cli/) for commands you can run from a checkout.
- [Read the core concepts](/HoBo/guide/concepts/) for how Camps, Yards and Junctions fit together.
- [Use HoBo with an agent](/HoBo/agents/) for scoped credentials and tools.
- [Browse the example source](https://github.com/Hobo-Labs/HoBo/tree/main/examples) for apps you can copy.
- [Check provider support](/HoBo/guide/status/#what-runs-today) for what runs today.
- [Troubleshoot a problem](/HoBo/troubleshooting/) for common failures and fixes.
