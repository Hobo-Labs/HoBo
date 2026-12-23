import type { CampId } from "@hobo/cd-core";
import { expect, it } from "vitest";
import {
	deployedPreviewSuites,
	RELAY_PREVIEW_DEPLOYMENT_SUITE,
} from "../src/ci-relay-verify.js";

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
		await suites.supports?.({ suite: RELAY_PREVIEW_DEPLOYMENT_SUITE, campId }),
	).toBe(true);
	expect(await suites.supports?.({ suite: "absent", campId })).toBe(false);
});
