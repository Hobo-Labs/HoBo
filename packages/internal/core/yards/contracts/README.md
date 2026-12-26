Consumer/provider pacts for the boundaries `@hobo/yards` sits on live under `pacts/`,
and every pact file is listed in [`pact-inventory.md`](pact-inventory.md).

- `yard-camp-scope`: `@hobo/yards` → `@hobo/camps`. An attached Camp takes its provider
  and qualified id from the Yard, and a Camp that claims another provider is refused.
  `test/yard-camp-scope.pact.test.ts` replays it.
- `yard-binding-rows`: `@hobo/control-plane` → `@hobo/yards`. The planning shape the selection
  path reads binding rows from, including the refusals (`YARD_BINDING_EMPTY_CONSTRAINT`,
  `YARD_BINDING_DUPLICATE`) that keep rows a canonical set rather than an ordered list.
  `test/yard-binding-rows.pact.test.ts` replays it.

Both boundaries are in-process calls, so each replay passes the recorded request to the real
Yard composition and compares its result, or the code of its refusal, with the recorded response.
