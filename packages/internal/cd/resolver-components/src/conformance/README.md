# `src/conformance/` — the resolver-component conformance kit

`runResolverComponentConformance(target)` drives a loaded component through
`componentResolvers` against the upstream you supply and returns a
`ConformanceReportRecord` with these checks, in order:

`describe.matches-manifest`, `describe.deterministic`, `reconcile.converges`,
`reconcile.idempotent`, `reconcile.updates`, `read.observes`,
`observe.retained-not-drift`, `outputs.secret-free`,
`egress.within-allowlist`, `credential.bound-hosts-only`,
`ownership.foreign-refused`, `delete.removes`,
`delete.idempotent`, `instances.typed`.

`fakes.ts` provides in-memory upstreams for the reference components
(`createFakeUploadEndpoint`, `createFakeSftpBridge`); each checks the bearer
token the host attaches, so a run without host-side injection fails.

The target names two owners, `owner` and `otherOwner`.
`ownership.foreign-refused` repeats reconcile, update, read and delete for the
second owner against the resource the first one created. Each must fail with
`RESOLVER_OWNERSHIP_UNPROVEN` and send nothing but GET and HEAD, whatever
authority the request declares. The check then calls `read` directly with a
made-up owner and physical id, which the host never does, and fails a component
that returns either.

## Runbook

- Run the kit locally before publishing; a report with `passed: false` lists
  the failing check ids (`failedChecks(report)`), each with a detail string.
- `observe.retained-not-drift` failing means a retained field leaked into
  `drift_kind`: declare it in the class's `retained_fields` and re-sign.
- `ownership.foreign-refused` failing means `read` hid an existing resource or
  copied the owner or physical id of its request, or sent something other than
  GET or HEAD; the detail names which. Report every existing resource, and only
  what the provider returned.
- `instances.typed` accepts a list or a typed `unsupported` refusal; anything
  else (a trap, an untyped error) fails.
