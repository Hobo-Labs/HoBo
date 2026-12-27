---
layout: ../../layouts/Docs.astro
title: Where to run your app
description: "Try HoBo in a browser, develop locally, rehearse on your server or check managed hosting options. See what runs, what persists and who pays."
---

# Where to run your app

HoBo helps you run an app and decide where to host it. **Start in the browser**
to see a working example without an account. HoBo is in pre-release.

- [Try an app in this tab](#try-an-app-in-this-tab) · No install
- [Develop on my computer](#develop-on-my-computer) · Edit the code
- [Use my own server](#use-my-own-server) · Rehearse offline
- [Use managed hosting](#use-managed-hosting) · Check availability

Already chose an app?

- [Use Nod for the first time](/HoBo/guide/nod/) · From browser example to removal
- [Set up Nod](/HoBo/guide/getting-started/#set-up-nod-on-a-computer-you-control) · Your own assistant
- [Understand the cost](/HoBo/guide/getting-started/#understand-what-you-could-pay) · Before you pay
- [Reconnect a model](/HoBo/guide/getting-started/#reconnect-a-model) · When Nod stops answering
- [Pause or recover Nod](/HoBo/guide/getting-started/#recover-or-stop-nod) · Keep your data
- [Delete Nod](/HoBo/guide/getting-started/#delete-nod) · Remove its data
- [Hand over an app](/HoBo/guide/getting-started/#hand-over-a-production-app) · Production checklist

## Try an app in this tab

- **You need:** a browser with JavaScript and WebAssembly. No account.

1. [Open Nod on the examples page](/HoBo/examples/#nod).
2. Select **Edit rules**, choose **Keep it on this device** and select
   **Apply rules**. The default rule also publishes a public Netlify copy.
3. Select **Run app**. When Nod opens, ask it to draft a short message.

- **Expect:** a draft in the same tab. There’s no account, cloud bill or
  public URL. The app stops when you close the tab. Browser settings may stay.
- **If it fails:** read the message beside the button and reload to try again.
  If **This browser** says **Unsupported**, use the local tutorial below.
- **Next:** [follow your first use of Nod](/HoBo/guide/nod/)
  or [check what you could pay](/HoBo/guide/getting-started/#understand-what-you-could-pay).

## Develop on my computer

[Build the local example](/HoBo/guide/getting-started/#build-a-local-example)
to run a web page and its private API on your computer.

- **You need:** Git, Node.js 24 and pnpm 12.30.1.
- **Expect:** add `?name=Bo` to the printed address and look for
  **howdy, Bo**. There’s no cloud bill.
- **If it fails:** add `--port 4100` to the command when the port is busy.
- **Next:** press **Ctrl+C** in the terminal to stop the server. Closing the
  browser leaves it running. Your files stay on disk.

## Use my own server

- **You need:** a machine you administer with the same
  [source setup](/HoBo/guide/getting-started/#prerequisites). You pay for it.

Run the [self-host example](https://github.com/Hobo-Labs/HoBo/tree/main/examples/self-host-yard)
from the repository root.

```sh
pnpm --filter @hobo/example-self-host-yard test
```

It runs the controller that records deployments and simulates the hosting
provider.

- **Expect:** passing tests that reopen a local database and recover
  deployment history. They clean up their temporary data and leave no public
  app or background service.
- **If it fails:** keep the terminal connected until the tests finish, then
  check the [common failures](/HoBo/troubleshooting/common-failures/).
- **Next:** if you need an always-on site, check
  [provider support](/HoBo/guide/status/#what-runs-today) first.

## Use managed hosting

**HoBo isn’t accepting hosted tenants yet.** [Check the trail map](/HoBo/guide/status/#what-runs-today)
for supported provider paths.

- **You need:** a supported provider account, permission to deploy and a budget.
- **Expect:** a default `up` runs the app on your computer and creates nothing
  at a provider. An approved live run sends changes to the provider. Verify the app at its provider URL.
- **If it fails:** stay local when the account, permission or budget is missing.
- **Next:** the provider can keep running the app and billing your account
  after you disconnect. To stop charges, remove the deployment and check for
  retained storage and other billable resources in that account.
