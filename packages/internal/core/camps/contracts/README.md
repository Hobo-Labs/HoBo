Consumer/provider pacts for the `@hobo/camps` → `@hobo/runtime-local` binding resolver boundary live under `pacts/`.

`test/local-runtime-binding-resolver.pact.test.ts` replays it: `resolveLocalBindings` must ask for the recorded resource and property and put the recorded value in the environment.
