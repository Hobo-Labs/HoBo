# @hobo/testing-contract-harness

Production PACT consumer/provider harness for HoBo service boundaries (`HOBO-582` / S0-05).

Zero runtime dependencies — consumed by other packages only as a `devDependency`.

## Generated contracts and local replay

For new owned service boundaries, write a consumer and provider test under
`test/contracts/<name>.pact.test.ts`. Follow the [Pact JS consumer guide](https://docs.pact.io/implementation_guides/javascript/docs/consumer)
and [provider guide](https://docs.pact.io/implementation_guides/javascript/docs/provider).
Keep generated contracts outside Git and [share them through the broker](https://docs.pact.io/getting_started/sharing_pacts).

This harness also supports legacy replay fixtures under `contracts/pacts/`.
Keep their coverage during migration. Local mock responses alone do not
establish provider compatibility. For matching method, path and headers,
the first matching declared body wins. If none matches, replay returns the
first bodyless candidate or a 404 when no fallback exists.

Inventory table columns: Boundary | Consumer | Provider | Protocol | Pact file/test | Provider verification | Mock used | Status.

Status progresses `consumer_tested` → `provider_verified`.

## Public API

- `parsePactDocument` — parse-don't-validate entry for pact JSON (mirrors `data-models/contract-harness.cue`); a request method is one of `GET`, `HEAD`, `POST`, `PUT`, `PATCH` or `DELETE`; header maps keep keys such as `__proto__` as data
- `loadPactDirectory` — load non-recursive `*.pact.json` from a directory
- `createMockProviderFromPact` — consumer-side in-process mock (matches exact method/path; declared request headers by case-insensitive name and exact value; request bodies by the same rule as `verifyPact` response bodies; otherwise 404 `PACT_NO_INTERACTION`)
- `verifyPact` — provider verification (exact provider identity/status; declared response headers by case-insensitive name and exact value; response body recursive-subset: objects need every declared key as an own property and may carry extra keys, arrays must match in length and element by element)
- `checkPactInventory` — pact file ↔ inventory drift gate
- `specVocabulary`, `pinnedSpecVocabulary` and `specDocumentPactFailures` — hold a pact to a protocol published as Markdown prose rather than OpenAPI (auth.md, for example). The vocabulary is every route the document names (HTTP request lines, inline code paths, URLs in examples) and every field it names (JSON example keys, form pairs in HTTP examples and inline code). `specDocumentPactFailures` reports each interaction whose route, query key, request field or response field (at any depth) is outside it. `pinnedSpecVocabulary` reads a committed copy only when its SHA-256 matches the recorded pin, and throws `SpecDocumentPinError` otherwise. It catches names a client, its fake and its pact invented together; it does not check that a documented field sits on the right route
- `openApiPactFailures` — holds a pact to the provider's own OpenAPI document: every interaction's method and path must be a documented operation (a literal segment wins over a `{template}`), its query keys declared parameters with every required one sent, its status a documented response, and its request and response bodies valid against the documented JSON schemas (`$ref`, `allOf`/`anyOf`/`oneOf`, `type`, `nullable`, `enum`, `required`, `additionalProperties`, `items`). Formats and bounds are not checked, since pact fixtures carry synthetic ids. Code and pact can agree with each other and still describe a response the provider never sends; this is the check that catches it
- `pinOpenApiOperations` — cuts a provider's OpenAPI document down to the operations a set of pacts use and the components they reference, drops its illustrative `example` values, and records where and when it was fetched and the full document's SHA-256 under `info.x-hobo-pin`, so a package can commit a small pinned copy
- `@hobo/testing-contract-harness/ts-source-loader` — `node --experimental-transform-types --import` hook that resolves a relative `./x.js` import to its `./x.ts` source, so tests spawn TypeScript children on Node alone instead of tsx

The effect-aware isolation/mocks/fault-injection helpers (ADR-0136:
`createEffectIsolation`, `mocksForEffects`, `filterPureContracts`,
`dualFixturesForEffects`, `runResilienceFaultInjection`, `captureContractEffects`)
live in `@hobo/contracts` so this package stays dependency-free (a
`@hobo/testing-contract-harness → @hobo/contracts → @hobo/core` chain would close a
package-graph cycle with `@hobo/core`'s dev-time PACT usage of this harness).

## Commands

```bash
pnpm exec turbo run build test --filter ./packages/internal/testing/contract-harness
```

To benchmark the built mock, run these commands from this directory on Node 24.

```bash
pnpm run build
node test/benchmarks/mock.mts
```

Each workload includes provider creation and 16,000 requests. The benchmark
checks the selected responses and reports the minimum, median and nearest-rank P95 of 15 runs after three
warmups. It covers one interaction, distinct routes and shared routes.

## Data models

Protobuf-first shapes live in `data-models/contract-harness.proto`; CUE constraints in `data-models/contract-harness.cue`. TypeScript interfaces mirror the protobuf messages; parity is enforced by `test/pact-parse.test.ts` fixtures.
