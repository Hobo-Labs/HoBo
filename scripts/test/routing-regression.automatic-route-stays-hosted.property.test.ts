import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import fc from "fast-check";
import { main } from "../ci/route-runner.mts";
import { RUNS, SEED } from "./support/routing-regressions.ts";

it("#1972: an automatic run without a pin or a batch stays on GitHub-hosted and reads nothing", async () => {
	const committed = readFileSync(".hobo/ci.json", "utf8");
	const hosted = JSON.parse(committed).runnerRouting.labels.github;
	const repository = "Hobo-Labs/HoBo";
	const log = console.log;
	console.log = () => {};
	try {
		await fc.assert(
			fc.asyncProperty(
				fc.record({
					event: fc.constantFrom(
						"pull_request",
						"push",
						"merge_group",
						"schedule",
						"workflow_dispatch",
					),
					head: fc.constantFrom(repository, "someone/HoBo", undefined),
					attested: fc.boolean(),
					localRunner: fc.boolean(),
					fleet: fc.constantFrom("hobo", "acme", "ubuntu-24.04"),
				}),
				async ({ event, head, attested, localRunner, fleet }) => {
					const project = JSON.parse(committed);
					project.runnerRouting.localRunner = localRunner;
					project.runnerRouting.labels.fleet = fleet;
					const reads: string[] = [];
					const decision = await main(
						[`--attested=${attested}`],
						{
							GITHUB_EVENT_NAME: event,
							GITHUB_REPOSITORY: repository,
							GITHUB_TOKEN: "job-token",
							GITHUB_RUN_ID: "51",
							GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/pricing-ci.yml@refs/heads/main`,
						},
						{
							routingConfig: JSON.stringify(project),
							eventPayload:
								head === undefined
									? undefined
									: {
											pull_request: {
												head: { repo: { full_name: head } },
												base: { repo: { full_name: repository } },
											},
										},
							fetch: async (url) => {
								reads.push(String(url));
								return new Response(null, { status: 404 });
							},
						},
					);
					assert.deepEqual(
						[decision.tier, decision.runner, reads],
						["github", hosted, []],
					);
				},
			),
			{ seed: SEED + 11, numRuns: RUNS },
		);
	} finally {
		console.log = log;
	}
});
