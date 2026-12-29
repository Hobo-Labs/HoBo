import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLOUD_EVENTS } from "@hobo/control-plane";
import { expect, it, onTestFinished } from "vitest";
import { createDefaultYardRuntime } from "../src/platform/compose.js";
import { openLocalDeploymentEvents } from "../src/project-ownership.js";

it.each([
	["the Yard", async () => createDefaultYardRuntime({ env: {} }).store],
	[
		"the project folder",
		async () => {
			const project = await mkdtemp(join(tmpdir(), "hobo-clock-"));
			onTestFinished(() => rm(project, { recursive: true, force: true }));
			return openLocalDeploymentEvents(project);
		},
	],
])("records when each deployment change happened in %s", async (_, open) => {
	const store = await open();
	onTestFinished(() => store.close());
	const before = Date.now();
	const { appended } = await store.append(
		"deployment:shop",
		[
			{
				type: CLOUD_EVENTS.DeploymentRequested,
				data: { deploymentId: "shop", tenant: "acme" },
			},
		],
		{
			expectedSeq: 0,
			tenant: "acme",
			actor: { kind: "user", id: "user:ada" },
		},
	);
	const recorded = Date.parse(appended[0]?.ts ?? "");
	expect(recorded).toBeGreaterThanOrEqual(before);
	expect(recorded).toBeLessThanOrEqual(Date.now());
});
