import { describe, expect, it } from "vitest";
import { parsePublishedManifest } from "../src/ports/capability-manifest.js";
import {
	bindProviderCapabilities,
	estimateNonzeroMonthlyRate,
	publishMappedManifest,
} from "../src/ports/provider-mapping.js";

const service = {
	port: "compute",
	resourceClass: "service",
	providerService: "web",
	features: ["http"],
};

describe("built-in capability mappings", () => {
	it("rejects ambiguous ports before a client can resolve to the wrong service", () => {
		const classes = {
			web: service,
			jobs: { ...service, providerService: "batch" },
		};
		expect(() =>
			bindProviderCapabilities(classes, ["jobs", "web"], (key) => key),
		).toThrow("Duplicate provider port compute");
	});
	it("indexes only the selected entries and preserves request order and multiplicity", () => {
		const classes = { web: service, jobs: { ...service, port: "batch" } };
		const { capabilities, mappingFor } = bindProviderCapabilities(
			classes,
			["web"],
			(key) => key,
		);
		expect(mappingFor("compute")).toBe(service);
		expect(mappingFor("batch")).toBeUndefined();
		expect(mappingFor("constructor")).toBeUndefined();
		expect(
			capabilities[0]?.satisfies({
				port: "compute",
				features: ["b", "http", "a", "b"],
			}),
		).toEqual({ kind: "partial", missing: ["b", "a", "b"] });
	});
	it.each([
		["0", "unknown"],
		["0.0000", "unknown"],
		["0.000001", "estimate"],
	])(
		"keeps the status of a nonzero-only estimate at %s",
		(marginalPrice, status) => {
			const signal = estimateNonzeroMonthlyRate({
				sku: "request",
				unit: "call",
				included: 12,
				marginalPrice,
			});
			expect(signal.pricingStatus).toBe(status);
			expect(signal.marginalPrice).toBe(marginalPrice);
		},
	);
});

describe("published vendor terms", () => {
	const manifest = {
		providerId: "@hobo/cloud-example",
		regions: ["eu"],
		ports: ["web"],
		classes: { web: service },
		rates: {
			web: { sku: "request", unit: "call", marginalPrice: "0", included: 0 },
		},
		transcribedOn: "2024-02-29",
		auth: { mode: "svid-federation", tokenAudience: "aud", exchange: "sts" },
	} as const;

	it("round-trips the dated terms an adapter declares", () => {
		const terms = {
			url: "https://example.com/terms#usage",
			reviewedOn: "2024-02-29",
		};
		const parsed = parsePublishedManifest(
			publishMappedManifest({ ...manifest, terms }),
		);
		expect(parsed.errors).toEqual([]);
		expect(parsed.terms).toEqual(terms);
	});

	it("publishes no terms for an adapter without a review record", () => {
		const parsed = parsePublishedManifest(publishMappedManifest(manifest));
		expect(parsed.errors).toEqual([]);
		expect(parsed.capabilities).not.toHaveProperty("terms");
		expect(parsed).not.toHaveProperty("terms");
	});
});
