# saas-starter

Sign in as a fixture user, save a private record, then watch a second user
fail to open it. One public web app, one private API.

**Execution mode: local fixture.** The app runs in one process on your
machine with two synthetic users and in-memory records. It uses no cloud
account, password, payment, email or live provider.

## Run

From the repository root, after [installing the workspace](../../README.md#quickstart)
with Git, Node.js 24 and pnpm 12.30.1. Docker isn’t needed.

```sh
pnpm hobo dev --serve --cwd examples/saas-starter
```

Open the URL after `listening on`.

1. Choose **ada** and save a record.
2. Open the record and copy its address, for example `/records/record-1`.
3. Go back, sign out and choose **grace**. The list is empty.
4. Open the copied address. The page says **Record not found.** and returns
   404, the same answer as for a record that doesn’t exist.

If you see `EADDRINUSE`, rerun with `--port 4100`.

## Reset and stop

- **Delete my records and sign out** removes the signed-in user’s records and
  sessions. Other users keep theirs.
- Press <kbd>Ctrl</kbd> + <kbd>C</kbd> to stop. Everything is in memory, so the
  next start is empty.

## Setup time

Measured once on December 23, 2026, from a clean checkout on 4-core Linux with
Node.js 24. Your network and disk change these numbers.

| Step | Time |
| --- | --- |
| `pnpm install --frozen-lockfile`, empty package store | 25 s |
| First start, including the one-time CLI build | 36 s |
| Later starts | 9 s |

## Source

| File | What it does |
| --- | --- |
| [`src/bindle.ts`](src/bindle.ts) | Wires web → API → records without naming a provider. |
| [`src/api.ts`](src/api.ts) | Holds sessions and records. Every record read checks its owner. |
| [`src/webapp.ts`](src/webapp.ts) | Renders the pages and keeps the session token in an `HttpOnly`, `SameSite=Strict` cookie. |
| [`data-models/`](data-models/) | Defines the messages in protobuf and their rules in CUE. `pnpm run codegen` writes `src/_generated/`. |
| [`test/contracts/web-to-api.pact.test.ts`](test/contracts/web-to-api.pact.test.ts) | Generates the web-to-API Pact from the web app, then checks the API answers it, refusals included. |
| [`test/bindle.test.ts`](test/bindle.test.ts) | Runs the walkthrough twice with a reset between and checks the Bindle graph. |

## Check it

```sh
pnpm --filter @hobo/example-saas-starter test
```

The tests also cover the unhappy paths. An unknown user gets 401, a blank
record gets 400 and a signed-out save gets 401.

## Limitations

- Choosing a name is the whole sign-in. Replace it with a real identity
  provider before anyone else can reach the app.
- The Bindle declares a `kv` resource for records, but the handlers keep them
  in memory. Restarting loses them.
- Hosting this on a cloud provider needs its own Yard, credentials and
  approval. This example doesn’t cover or prove that work.

[More examples](../README.md) · [Get help](../../SUPPORT.md)
