# `@hobo/management` contracts

PACT consumer is `@hobo/ui-control-api`; provider is this package's pure surface.
Interactions mirror the HTTP mapping used by the control API adapter.

`test/management-surface.pact.test.ts` replays `pacts/management-surface.pact.json` against that
surface, each interaction on a new HoBo home set up by its provider states.
