---
layout: ../../layouts/Docs.astro
title: Getting started
description: "Run a web page and a private API locally, greet Bo by name, then trace the request through your first Bindle."
---

# Getting started

Start with a greeting. By the end of this guide you’ll have a web page
calling a private API, and you’ll know which line connects them.

## Prerequisites

Use Git, Node.js 24 and pnpm 10.33.4. HoBo is pre-release. Work from a
Git clone with submodules. **Do not run `npx hobo`.** It runs a different
package. The root command `pnpm hobo` uses the `@hobo/cli` workspace CLI.
This example needs no cloud account.

## Run the example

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

## Follow the greeting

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

The demo sends three requests to the same URL. When the credit expires,
the Worker takes over from Lambda. At the lowest cap, the expected result
is `503 budget-exhausted`. The demo removes its deployments on exit.
The shared `alchemy-floci` container can stay running.

## Where to next

- [Explore the CLI](/HoBo/guide/cli/) for commands you can run from a checkout.
- [Read the core concepts](/HoBo/guide/concepts/) for how Camps, Yards and Junctions fit together.
- [Use HoBo with an agent](/HoBo/agents/) for scoped credentials and tools.
