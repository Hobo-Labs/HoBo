# multi-cloud-shop

A HoBo example shop: a **storefront web app**, a **shop API**, a **products kv
store**, an **orders queue**, and the **bindle** that wires them — one unchanged
bindle. Provider selection belongs on a **Yard**, not inside the Bindle. The
local Yard advertises `kv` + `queue`, so `hobo plan` / `hobo up` can demo this
package on the default lane. Live AWS/Azure apply is still credential-gated.

**Execution mode: local fixture.** The app runs in one process on your machine
with a synthetic catalog and an in-memory queue. It makes no payment, shipping,
email or live provider call.

## Run

From the repository root, after [installing the workspace](../../README.md#quickstart)
with Git, Node.js 24 and pnpm 12.30.1. Docker isn’t needed.

```bash
pnpm hobo dev --serve --cwd examples/multi-cloud-shop
```

Open the URL after `listening on`.

1. Choose a quantity and **Queue fake order**. The page shows `order-1`.
2. Choose **Retry the same order**. It is still `order-1`, because the retry
   carries the same `Idempotency-Key`.
3. Change the quantity and retry. The page refuses the changed order with 409
   and queues nothing.

If you see `EADDRINUSE`, rerun with `--port 4100`.

## Reset and stop

Press <kbd>Ctrl</kbd> + <kbd>C</kbd> to stop. The queue is in memory, so the next
start is empty and the first order is `order-1` again.

## Setup time

Measured once on December 23, 2026, from a clean checkout on 4-core Linux with
Node.js 24. Your network and disk change these numbers.

| Step | Time |
| --- | --- |
| `pnpm install --frozen-lockfile`, empty package store | 25 s |
| First start, including the one-time CLI build | 31 s |
| Later starts | 8 s |

## The pieces

| File | What it is |
|---|---|
| [`src/api.ts`](src/api.ts) | The shop API — a plain fetch handler exposing `GET /products` and `POST /orders`. |
| [`src/webapp.ts`](src/webapp.ts) | The storefront (plain fetch handler). It lists the API’s products and forwards orders. |
| [`src/bindle.ts`](src/bindle.ts) | The bindle config that does the wiring — strictly provider-neutral (provider pins are forbidden on a Bindle). |
| [`test/bindle.test.ts`](test/bindle.test.ts) | Proves the graph, the walkthrough, the pact pin, and manifest determinism. |
| [`test/contracts/web-to-api.pact.test.ts`](test/contracts/web-to-api.pact.test.ts) | Generates the order Pact from the storefront, then checks the API answers it. |

```ts
export default bindle("multi-cloud-shop", (b) => {
	const products = b.kv().allow("get", "set");
	const orders = b.queue().allow("enqueue");
	const api = b.api(() => shopApi).dependsOn(products, orders);
	const web = b.web(() => storefront).dependsOn(api);
	return { products, orders, api, web };
});
```

## Two providers, one bindle

The bindle is provider-agnostic by rule: `assertNoBindleProviderSelection`
(`@hobo/bindles`) throws `bindle-provider-selection-forbidden` on any cloud
provider pin. Provider selection belongs on a **Yard** — attach this same
definition to a provider-specific Camp/Yard (for example, import `* as aws` from `@hobo/cloud-defaults/aws` and use
`aws.Yard({ name: "prod", camps: [camp("prod")] })`, see
`examples/self-host-yard`) per target cloud. `targetFromBindleDefinition`
(from `@hobo/commands`) plus `collectBindleManifest` (from `@hobo/bindles`) compile
it to the same manifest IR with the same canonical hash on every run — the
test asserts this — so deploying to a second provider changes zero bindle
bytes.

## Plan and test

```bash
pnpm hobo plan --cwd examples/multi-cloud-shop
pnpm hobo up --cwd examples/multi-cloud-shop
pnpm --filter @hobo/example-multi-cloud-shop test
```

(`pnpm hobo` builds `@hobo/cli` on first use; `pnpm --filter @hobo/cli exec
hobo …` does not work because pnpm never self-links a package's own bin.)

`hobo plan` lists what `hobo up` starts on your computer and changes nothing.
`hobo up` prints the shop's address. The shop keeps running until you stop it:

```bash
pnpm hobo down --cwd examples/multi-cloud-shop
```

Do not pin a cloud provider on the Bindle. Attach a provider-specific Yard
instead.

## How this maps to HoBo's architecture

The API is protobuf-first: its shapes live in `data-models/shop.proto` with
matching CUE constraints in `data-models/shop.cue`, and `src/api.ts` imports the
**generated** `Product`/`ProductList`/`OrderRequest`/`OrderAccepted` types from
`src/_generated/shop_pb.ts` (run
`buf generate data-models --template ../../buf.gen.yaml -o src/_generated` to
regenerate). Following **parse, don't validate**, `src/api.ts` runs untrusted
order JSON through the generated `checkOrderRequest`, so the CUE rules refuse a
blank SKU or an out-of-range quantity before anything is queued.

In HoBo's event-driven model placing an order is a **command**; the API
**actor** appends `order.Placed` **events** to the **event store**, a
**projection** (materialized view) folds them into an order-book **snapshot**,
and the storefront reads that snapshot from the **read store**. This example
declares the resources for that plane (the `orders` queue, the `products` kv)
but stops before running it: the handlers here are in-memory, honest fixtures —
no live provider, event store, or read store is exercised. The web→API boundary
is pinned by the catalog PACT in `contracts/pacts/web-to-api.pact.json` and by
the generated order PACT in `test/contracts/`.

## Limitations

- The catalog, queue and retry keys live in memory. The declared `kv` and
  `queue` resources aren’t used by the handlers.
- A live deployment needs its own Yard, credentials and approval. This example
  doesn’t cover or prove that work.

[More examples](../README.md) · [Get help](../../SUPPORT.md)
