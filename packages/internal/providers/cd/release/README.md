# Release diagnostics

The CLI passes `releaseDiagnostics` to the CD reconciler for release and relay deployments. It supplies operator guidance for npm authentication and missing provenance, and validates credential references and scopes in structured GitHub Pages and OCI registry refusals. A refusal by HTTP status keeps the method and status, such as `POST:422`. Observations retain the registered code and its fixed remediation. Raw provider messages, remediations and subjects are dropped.

## Testing

`pnpm --filter @hobo/cd-release test` runs the suite. The Vitest config finds
the shared SQLite provider setup (`test/setup/install-sqlite-provider.ts`)
through `repoPath` from `@hobo/repo-root`. The release-reason contract vets
its records with the pinned cue from `cueBinary()` and fails, rather than
skipping, when cue v0.18.0 is not available.
