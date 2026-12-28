# HoBo CI CLI

This CLI project owns the `hobo-ci` executable. It forwards lifecycle commands
to `hobo ci` and defaults to the [parent CI project](../README.md). An explicit
`--project` takes precedence. Set `HOBO_BIN` to select a particular HoBo binary.

The main HoBo CLI imports the configured preparation step from this project.
The adapters in `src/platform/` bind GitHub connection setup, owner sign-in, the session cache and secret
store adapters to `prepareCi` from `@hobo/ci/core`. The hosted relay imports
`@hobo/ci/bindle` to add GitHub fields to the shared relay configuration.

Run `pnpm --filter @hobo/ci test` from the repository root.
