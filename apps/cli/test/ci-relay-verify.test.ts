import type { CampId } from "@hobo/cd-core";
import { expect, it } from "vitest";
import {
	bitwardenRelayProbe,
	commitCheckingProbe,
	deployedPreviewSuites,
	RELAY_PREVIEW_DEPLOYMENT_SUITE,
} from "../src/ci-relay-verify.js";

it.each(["during", "after"])(
	"rejects deadline expiry %s the last readiness probe",
	async (expiry) => {
		const origin = "https://relay.example";
		const commit = "c".repeat(40);
		const timeouts: number[] = [];
		let now = 0;
		const probe = commitCheckingProbe(
			async (request) => {
				timeouts.push(request.timeoutMs);
				if (timeouts.length === 3 && expiry === "during") now = 12_000;
				return {
					status: 200,
					body: JSON.stringify({ ready: true, commit }),
					headers: {},
				};
			},
			{ origin, commit },
		);
		const monitor = bitwardenRelayProbe({ origin, probe }, 12_000, () => now);
		const read = (path: string) =>
			monitor.transport({
				method: "GET",
				url: origin + path,
				timeoutMs: 5000,
				maxResponseBytes: 16384,
				headers: {},
			});
		await read("/healthz");
		await read("/readyz");
		expect(monitor.verified()).toBe(true);
		now = 10_000;
		if (expiry === "during") {
			await expect(read("/readyz")).rejects.toThrow("deadline");
		} else {
			await read("/readyz");
			now = 12_000;
		}
		expect(monitor.verified()).toBe(false);
		await expect(read("/readyz")).rejects.toThrow("deadline");
		expect(timeouts).toEqual([5000, 12_000, 2000]);
	},
);

it("supports only the deployed preview suite, without reading a deployment", async () => {
	const suites = deployedPreviewSuites({
		intended() {
			throw new Error("unexpected read");
		},
		async deployment() {
			throw new Error("unexpected read");
		},
	});
	const campId = "relay/preview" as CampId;
	expect(
		await suites.supports({ suite: RELAY_PREVIEW_DEPLOYMENT_SUITE, campId }),
	).toBe(true);
	expect(await suites.supports({ suite: "absent", campId })).toBe(false);
});
