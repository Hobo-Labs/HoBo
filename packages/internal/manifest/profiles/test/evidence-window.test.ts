import { describe, expect, it } from "vitest";

import {
	PROVIDER_EVIDENCE_WINDOW_MS,
	ProviderEvidenceDateError,
	providerEvidenceExpiresAtMs,
} from "../src/index.js";

describe("the provider evidence window", () => {
	it("expires 90 days after the day a person read the source", () => {
		expect(new Date(providerEvidenceExpiresAtMs("2026-08-08"))).toEqual(
			new Date("2026-11-06T00:00:00.000Z"),
		);
		expect(PROVIDER_EVIDENCE_WINDOW_MS).toBe(7_776_000_000);
	});

	it.each(["", "soon", "2026-8-8", "2026-02-30", "2026-08-08T00:00:00Z"])(
		"refuses %j instead of returning a date nobody checked",
		(checkedAt) => {
			expect(() => providerEvidenceExpiresAtMs(checkedAt)).toThrow(
				ProviderEvidenceDateError,
			);
		},
	);
});
