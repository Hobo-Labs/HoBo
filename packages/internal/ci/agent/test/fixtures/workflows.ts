import type { JobSample } from "../../src/workflows.js";

export const riskyWorkflow = `on: pull_request_target
permissions: write-all
jobs:
  check:
    strategy:
      matrix:
        node: [22,22]
    steps:
      - uses: actions/checkout@main
      - run: pnpm install
  call:
    uses: acme/workflows/.github/workflows/lint.yaml@main
`;

export const constrainedWorkflow = `on: pull_request
permissions: {contents: read}
concurrency: group
jobs:
  check:
    timeout-minutes: 15
    steps:
      - uses: actions/setup-node@${"a".repeat(40)}
        with: { cache: pnpm }
      - run: pnpm install
  call:
    uses: ./.github/workflows/local.yml
`;

export const sharedAnchorsWorkflow = `on: pull_request
concurrency: validation
jobs:
  relay-validate:
    timeout-minutes: &timeout 40
    permissions: &read {contents: read}
    steps: &validation
      - uses: actions/checkout@main
      - env: &environment {CHECK: yes}
        run: pnpm test
      - env: *environment
        run: pnpm lint
  validate:
    timeout-minutes: *timeout
    permissions: *read
    steps: *validation
`;

export const truncatedWorkflows = ["on: {", "on: push\njobs: {a: *missing}"];

export const sample: JobSample = {
	runId: 1,
	attempt: 1,
	startedMs: 1,
	route: "linux",
	runner: "self",
	available: true,
	fallback: false,
	cache: "warm",
	conclusion: "success",
	queueMs: 5,
	durationMs: 45,
	costMicros: null,
};
export const before = { startMs: 0, endMs: 100, samples: [sample] };

const runs: Partial<JobSample>[] = [
	{},
	{ durationMs: 100 },
	{ durationMs: 30 },
	{ conclusion: "infrastructure", available: false },
	{ conclusion: "failure" },
	{ conclusion: "flaky", attempt: 2 },
	{ conclusion: "cancelled", durationMs: 200 },
	{ cache: "cold" },
	{ runner: "hosted", fallback: true },
];

export const runnerOutage = {
	startMs: 100,
	endMs: 200,
	samples: runs.map((run, index) => ({
		...sample,
		runId: index + 2,
		startedMs: 101,
		...run,
	})),
};
