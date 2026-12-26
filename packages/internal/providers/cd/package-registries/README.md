# Package registries for HoBo CD

Import `registrySources` from `@hobo/cd-package-registries/sources` and pass it to the CD composition to discover package versions and map registry notifications to subscriptions. The adapters check the published digest or hash the downloaded artifact before recording builds.

## Testing

`pnpm --filter @hobo/cd-package-registries test` runs the suite. The Vitest config finds
the shared SQLite provider setup (`test/setup/install-sqlite-provider.ts`)
through `repoPath` from `@hobo/repo-root`, so the path holds wherever the
package sits in the workspace.

The artifact consumer contract replays its pact through `pactTransport` from
`@hobo/cd-core/testing/http-pact`, a declared dependency, never through a
relative path into another package.

The package discovery tests run the driver against the contract cd-core exports
as `@hobo/cd-core/contracts/sources.packages.pact.json` and against the recorded
fixtures from `@hobo/cd-core/testing/sources`.

The package `typecheck` covers the TypeScript files under `test/` and `contracts/`.
