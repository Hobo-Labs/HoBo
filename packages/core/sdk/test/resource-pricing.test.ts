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

it("accepts an explicit unknown pricing declaration without invented cost terms", () => {
	const resource = defineResource({
		type: "kv",
		with: { providerId: "example", cost: { pricingStatus: "unknown" } },
	});
	expect(resource.cost).toEqual({
		sku: "",
		unit: "unknown",
		marginalPrice: "",
		pricingStatus: "unknown",
	});
});

it.each([
	"unknown",
	" UNKNOWN ",
	"\tUnKnOwN\n",
])("treats the unavailable unit %j as unpriced", (unit) => {
	for (const cost of [
		{ sku: "rate", unit, marginalPrice: "1" },
		{
			sku: "rate",
			unit,
			marginalPrice: "0",
			pricingStatus: "verified-zero" as const,
		},
	]) {
		const resource = defineResource({
			type: "kv",
			with: { providerId: "example", cost },
		});
		expect(resource.cost).toMatchObject({
			unit: "unknown",
			marginalPrice: "",
			pricingStatus: "unknown",
		});
	}
});

it("accepts a custom unit at the 128-code-unit limit", () => {
	const resource = defineResource({
		type: "kv",
		with: {
			providerId: "example",
			cost: { sku: "rate", unit: "x".repeat(128), marginalPrice: "1" },
		},
	});
	expect(resource.cost.pricingStatus).toBe("estimate");
});

it("rejects an oversized pricing unit, even when pricing is declared unknown", () => {
	for (const pricingStatus of ["estimate", "unknown"] as const) {
		expect(() =>
			defineResource({
				type: "kv",
				with: {
					providerId: "example",
					cost:
						pricingStatus === "unknown"
							? { sku: "rate", unit: "x".repeat(129), pricingStatus }
							: {
									sku: "rate",
									unit: "x".repeat(129),
									marginalPrice: "1",
									pricingStatus,
								},
				},
			}),
		).toThrow(/with\.cost\.unit/);
	}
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

it("makes unverified zero and positive estimates visible in the SDK", () => {
	for (const [marginalPrice, pricingStatus] of [
		["0.00", "unknown"],
		["1.25", "estimate"],
	] as const) {
		const resource = defineResource({
			type: "kv",
			with: {
				providerId: "example",
				cost: { sku: "rate", unit: "hour", marginalPrice },
			},
		});
		expect(resource.cost.pricingStatus).toBe(pricingStatus);
	}
});

it("reports incomplete terms as unknown even when marked verified zero", () => {
	const resource = defineResource({
		type: "kv",
		with: {
			providerId: "example",
			cost: {
				sku: "free",
				unit: "",
				marginalPrice: "0",
				pricingStatus: "verified-zero",
			},
		},
	});
	expect(resource.cost.pricingStatus).toBe("unknown");
	const missingSku = defineResource({
		type: "kv",
		with: {
			providerId: "example",
			cost: { sku: "", unit: "hour", marginalPrice: "1" },
		},
	});
	expect(missingSku.cost.pricingStatus).toBe("unknown");
});

it("rejects malformed complete prices and contradictory verified-zero evidence", () => {
	for (const marginalPrice of [
		"NaN",
		"1e2",
		"-1",
		" 1",
		"01",
		`0.${"1".repeat(127)}`,
	]) {
		expect(() =>
			defineResource({
				type: "kv",
				with: {
					providerId: "example",
					cost: { sku: "rate", unit: "hour", marginalPrice },
				},
			}),
		).toThrow(/with\.cost\.marginalPrice/);
	}
	expect(() =>
		defineResource({
			type: "kv",
			with: {
				providerId: "example",
				cost: {
					sku: "rate",
					unit: "hour",
					marginalPrice: "0.1",
					pricingStatus: "verified-zero",
				},
			},
		}),
	).toThrow(/verified-zero/);
});

it("does not report an unverified zero as an estimate", () => {
	const resource = defineResource({
		type: "kv",
		with: {
			providerId: "example",
			cost: {
				sku: "rate",
				unit: "hour",
				marginalPrice: "0.00",
				pricingStatus: "estimate",
			},
		},
	});
	expect(resource.cost.pricingStatus).toBe("unknown");
});

it("accepts bounded exact decimals without rounding", () => {
	const marginalPrice = `0.${"0".repeat(125)}1`;
	const resource = defineResource({
		type: "kv",
		with: {
			providerId: "example",
			cost: { sku: "rate", unit: "hour", marginalPrice },
		},
	});
	expect(marginalPrice).toHaveLength(128);
	expect(resource.cost).toMatchObject({
		marginalPrice,
		pricingStatus: "estimate",
	});
});

it("rejects an unrecognized pricing status even when its terms are incomplete", () => {
	const cost = { sku: "", unit: "", marginalPrice: "" };
	Reflect.set(cost, "pricingStatus", "unrecognized");
	expect(() =>
		defineResource({ type: "kv", with: { providerId: "example", cost } }),
	).toThrow(/with\.cost\.pricingStatus/);
});

it.each([
	"sku",
	"unit",
	"marginalPrice",
] as const)("normalizes a missing %s to an explicit unpriced catalog term", (field) => {
	const cost = { sku: "rate", unit: "hour", marginalPrice: "1" };
	Reflect.deleteProperty(cost, field);
	const resource = defineResource({
		type: "kv",
		with: { providerId: "example", cost },
	});
	expect(resource.cost).toMatchObject({
		sku: field === "sku" ? "" : "rate",
		unit: field === "unit" ? "unknown" : "hour",
		marginalPrice: "",
		pricingStatus: "unknown",
	});
});

it.each([
	"sku",
	"unit",
	"marginalPrice",
] as const)("normalizes a non-string %s to explicit unknown pricing", (field) => {
	const cost = { sku: "rate", unit: "hour", marginalPrice: "1" };
	Reflect.set(cost, field, 42);
	const resource = defineResource({
		type: "kv",
		with: { providerId: "example", cost },
	});
	expect(resource.cost).toEqual({
		sku: field === "sku" ? "" : "rate",
		unit: field === "unit" ? "unknown" : "hour",
		marginalPrice: "",
		pricingStatus: "unknown",
	});
});
