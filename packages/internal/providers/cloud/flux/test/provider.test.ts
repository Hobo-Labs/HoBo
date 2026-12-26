import { describe, expect, it } from "vitest";

import {
	FLUX_PIN,
	FLUX_PROVIDER_TARGET,
	FLUX_RIVET_RUNNER_RECIPE,
	HOBO_PROVIDER_FLUX_PACKAGE,
} from "../src/index.js";

describe("@hobo/cloud-flux", () => {
	it("identifies Orbit as a git mode, not a provider", () => {
		expect(HOBO_PROVIDER_FLUX_PACKAGE).toBe("@hobo/cloud-flux");
		expect(FLUX_PROVIDER_TARGET).toBe("flux");
		expect(FLUX_PIN.orbit).toContain("orbit.runonflux.com");
		expect(FLUX_RIVET_RUNNER_RECIPE.controlPlane).toBe("trusted-yard");
	});
});
