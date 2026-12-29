# HoBo CI CLI

`@hobo/ci-cli` owns the `hobo-ci` executable. It forwards lifecycle commands
to `hobo ci` and defaults to the [parent CI project](../README.md). An explicit
`--project` takes precedence. Set `HOBO_BIN` to select a particular HoBo binary.

The adapters in `src/platform/` bind GitHub connection setup, owner sign-in,
the session cache and secret stores to `prepareCi` from `@hobo/ci/core`.
Use `@hobo/ci-cli/bindle` for the relay configuration with GitHub fields.
The underlying `@hobo/ci/project` declaration stays provider-independent.

Run `pnpm --filter @hobo/ci-cli test` from the repository root.

When the parent and CLI builds both list the executable output, the release archive uses the CLI workspace entry once. Each workspace keeps its own TypeScript build record even when both compile the same project.

Use `pnpm --filter @hobo/ci-cli typecheck` to verify the CLI project and provider contract tests. The project test resolves the parent manifest through its package export. The dependency checker assigns output under a nested workspace to that workspace.

## Recovering a Bitwarden write

For Bitwarden, an invalid name, an ownership refusal or an explicit Vault
create or update rejection (HTTP 400, 401, 403, 404, 405, 409, 412 or 422)
returns the refusal after the write guard finishes. HoBo keeps the sign-in
available for correction without repeating the request. An ambiguous response,
an unverified write, or a failed cleanup after a create can still leave an
operation pending. A previously pending operation needs its original
provider receipt before the session can resume.

When a create or update loses its response, HoBo checks the original
encrypted request against the vault. It retries only the confirmation
read on HTTP 502, 503 or 504, up to three reads total. The check uses
the existing session and never resends the write.

After a prepared operation reaches a verified outcome, HoBo records
completion before releasing the local write guard. If the process stops
between these steps, reopening the same owner store finishes cleanup.
The record binds the guard path, request nonce, session selection and
both revision counters. It contains no vault values and grants no new
approval. A conflicting marker, a mismatch or an older interrupted write
without this evidence still requires the original provider receipt.
