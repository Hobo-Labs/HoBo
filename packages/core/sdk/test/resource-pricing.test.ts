import { expect, it } from "vitest";
import { defineResource } from "../src/resource.js";

it("represents absent provider pricing as unknown instead of a zero estimate", () => {
	const resource = defineResource({
		type: "kv",
		with: { providerId: "example" },
	});
	expect(resource.cost).toEqual({
		sku: "example.kv",
		unit: "unknown",
		marginalPrice: "",
		pricingStatus: "unknown",
	});
});

it("preserves an explicitly verified zero price", () => {
	const resource = defineResource({
		type: "kv",
		with: {
			providerId: "example",
			cost: {
				sku: "free",
				unit: "request",
				marginalPrice: "0",
				pricingStatus: "verified-zero",
			},
		},
	});
	expect(resource.cost).toEqual({
		sku: "free",
		unit: "request",
		marginalPrice: "0",
		pricingStatus: "verified-zero",
	});
});
