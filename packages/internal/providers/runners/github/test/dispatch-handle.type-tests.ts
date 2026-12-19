import { createGithubActionsClient, trackWorkflowRun } from "../src/index.js";

const client = createGithubActionsClient({
	owner: "hobo-dev",
	repo: "hobo-jobs",
	token: async () => "token",
});

export async function trackingNeedsTheDispatchHandle() {
	// @ts-expect-error
	await trackWorkflowRun(client, { id: 4242, htmlUrl: "" });
	// @ts-expect-error
	await client.getRun(4242);
	// @ts-expect-error
	await client.getRun({ id: 4242, htmlUrl: "" });
	// @ts-expect-error
	await client.containerDigestForRun("checkout-api", "run-4242");
	// @ts-expect-error
	await client.findDispatchedRun("hobo-runner.yml");
	const dispatched = await client.dispatchWorkflowRun({
		workflow: "hobo-runner.yml",
		ref: "main",
	});
	await trackWorkflowRun(client, dispatched);
	await client.containerDigestForRun("checkout-api", dispatched);
}

export async function noNewestImageLookup() {
	// @ts-expect-error
	await client.latestContainerDigest("checkout-api");
}
