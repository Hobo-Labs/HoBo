# @hobo/observability-status-page contracts

`pacts/status-page-projection.pact.json` records the consumer expectations of
the status-page read model as PACT interactions:

1. **Fold shape** — `slo.Measured` / `incident.*` / `maintenance.*` /
   `statuspage.*` events fold into scope-keyed rows (`project:<id>`,
   `tenant:<id>`, or an explicit `data.scopeKey`).
2. **Publish gate** — a public publish requires a non-empty declared-public
   component allowlist and yields the `statuspage.Published` audit payload.
   `test/redaction.test.ts` checks its content hash against the rendered bytes.

`test/status-page-projection.pact.test.ts` replays the contract through
`createStatusPageProjection` and `publishStatusPage`. The projection is
in-process (`defineProjection` from `@hobo/data-cqrs`): the paths name those
functions, and no HTTP provider serves them.
