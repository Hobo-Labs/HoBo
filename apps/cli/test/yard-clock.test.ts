import { CLOUD_EVENTS } from "@hobo/control-plane";
import { expect, it, onTestFinished } from "vitest";
import { createDefaultYardRuntime } from "../src/compose.js";

it("records when each deployment change happened", async () => {
	const { store } = createDefaultYardRuntime({ env: {} });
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
