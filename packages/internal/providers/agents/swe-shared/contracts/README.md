# `@hobo/agents-swe-shared` contracts

`swe-task-session.pact.json` records what a vendor SWE adapter gets back from
`runSweTask`: a governed edit-and-test task, the refusal of each guardrail-gated
action class, and an unclean sandbox report. A response is the protobuf JSON of
`SweTaskRunResult`. `test/swe-task-pact.test.ts` replays each session through
`runSweTask` and the default policy, with a scripted agent.
