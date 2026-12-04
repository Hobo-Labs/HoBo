# HoBo test fixtures

Tests that load `examples/hello-bindle` require the Hono adapter's built output.
The `@hobo/cli#build` Turbo task builds `@hobo/bindles-hono` before HoBo so
the fixture can load it after a HoBo build.
