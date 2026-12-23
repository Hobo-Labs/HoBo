# Contracts

Executable PACT evidence for `@hobo/runtime-local` runtime port boundaries.

`test/queue-clock.pact.test.ts` and `test/streamer.pact.test.ts` replay every
interaction of `pacts/queue-clock-port.pact.json` and `streamer-port.pact.json`
against the local queue, clock and streamer. A new interaction needs a handler
or a `providerState` there, or its case fails.
