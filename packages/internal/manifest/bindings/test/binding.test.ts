import { assertTotalOrder, fc } from "@hobo/core/order-laws";
import { describe, expect, it } from "vitest";
import {
	type BindingEndpoint,
	compareBindingEndpoints,
} from "../src/binding.js";

import {
	type CapabilityBindingInput,
	parseCapabilityBinding,
	parseSecretRef,
} from "../src/index.js";

const base: CapabilityBindingInput = {
	schemaVersion: "hobo.capability-binding/v1",
	id: "binding-01",
	resourceRef: "resource://yard/neon/db",
	capabilityProfileRef: "data.postgres/v1",
	bindingProfileRef: "binding.postgresql/v1",
	type: "postgresql",
	provider: "neon",
	endpoints: [
		{
			protocol: "postgresql",
			addressRef: {
				host: "ep-cool.us-east-2.aws.neon.tech",
				port: 5432,
				tls: true,
			},
			role: "primary",
		},
	],
	credentialRef: "hobo-secret://tenant/neon/db#connection",
	renewable: true,
	rotationSupported: true,
	revocationSupported: true,
	producerEvidenceRef: "evidence://neon/claimable-postgres/v1",
};

describe("capability binding", () => {
	it("refuses a binding of another schema version", () => {
		const other = "hobo.capability-binding/v2";
		expect(() =>
			parseCapabilityBinding(
				{ ...base, schemaVersion: other as typeof base.schemaVersion },
				parseSecretRef,
			),
		).toThrow(`unsupported capability binding schemaVersion ${other}`);
	});

	it("accepts provider-defined protocol identifiers", () => {
		const endpoint = {
			protocol: "example+mesh.v2",
			addressRef: { host: "db.example.test", tls: true },
		};
		const result = parseCapabilityBinding(
			{ ...base, endpoints: [endpoint] },
			parseSecretRef,
		);
		expect(result.endpoints[0]?.protocol).toBe(endpoint.protocol);
	});

	it.each(["null", "123", '["https"]', '{"toString":null,"valueOf":null}'])(
		"refuses a non-string protocol from a wire binding (%s)",
		(wireProtocol) => {
			const endpoint = {
				protocol: JSON.parse(wireProtocol),
				addressRef: { host: "db.example.test", tls: true },
			};
			expect(() =>
				parseCapabilityBinding(
					{ ...base, endpoints: [endpoint] },
					parseSecretRef,
				),
			).toThrow(/protocol identifier/u);
		},
	);

	it("keeps credential material out of the serialized binding", () => {
		const binding = parseCapabilityBinding(base, parseSecretRef);
		const serialized = JSON.stringify(binding);
		expect(serialized).not.toMatch(/postgresql:\/\//u);
		expect(serialized).not.toContain("password");
	});

	it("rejects a connection string smuggled into the endpoint host", () => {
		expect(() =>
			parseCapabilityBinding(
				{
					...base,
					endpoints: [
						{
							protocol: "postgresql",
							addressRef: { host: "user:pw@db.example.com", tls: true },
						},
					],
				},
				parseSecretRef,
			),
		).toThrow(/bare hostname/u);
	});

	it("rejects a binding with no endpoints", () => {
		expect(() =>
			parseCapabilityBinding({ ...base, endpoints: [] }, parseSecretRef),
		).toThrow(/no endpoints/u);
	});

	it("rejects an out-of-range port", () => {
		expect(() =>
			parseCapabilityBinding(
				{
					...base,
					endpoints: [
						{
							protocol: "postgresql",
							addressRef: { host: "db.example.com", port: 0, tls: true },
						},
					],
				},
				parseSecretRef,
			),
		).toThrow(/port is out of range/u);
	});

	it("canonically orders endpoints so equivalent bindings compare equal", () => {
		const pooled = {
			protocol: "postgresql" as const,
			addressRef: { host: "ep-cool-pooler.neon.tech", port: 5432, tls: true },
			role: "pooled",
		};
		// SAFETY: base declares one primary endpoint and the test does not mutate it.
		const primary = base.endpoints[0] as (typeof base.endpoints)[number];
		const a = parseCapabilityBinding(
			{ ...base, endpoints: [primary, pooled] },
			parseSecretRef,
		);
		const b = parseCapabilityBinding(
			{ ...base, endpoints: [pooled, primary] },
			parseSecretRef,
		);
		expect(JSON.stringify(a)).toBe(JSON.stringify(b));
	});
});

describe("compareBindingEndpoints", () => {
	it("is a total order on endpoints", () => {
		const addressRef = fc.record(
			{
				host: fc.constantFrom("a.example", "B.example"),
				port: fc.constantFrom(443, 5432),
				path: fc.constantFrom("", "/v1"),
				tls: fc.boolean(),
			},
			{ requiredKeys: ["host", "tls"], noNullPrototype: true },
		);
		const endpoint: fc.Arbitrary<BindingEndpoint> = fc.record(
			{
				protocol: fc.constantFrom("postgresql" as const, "https" as const),
				addressRef,
				role: fc.constantFrom("", "pooled", "Primary"),
			},
			{ requiredKeys: ["protocol", "addressRef"], noNullPrototype: true },
		);
		assertTotalOrder(compareBindingEndpoints, endpoint);
	});

	it("orders endpoints that share protocol, role and host independently of input order", () => {
		const direct = {
			protocol: "postgresql" as const,
			addressRef: { host: "ep-cool.neon.tech", port: 5432, tls: true },
			role: "primary",
		};
		const alternate = {
			...direct,
			addressRef: { ...direct.addressRef, port: 6543 },
		};
		const a = parseCapabilityBinding(
			{ ...base, endpoints: [direct, alternate] },
			parseSecretRef,
		);
		const b = parseCapabilityBinding(
			{ ...base, endpoints: [alternate, direct] },
			parseSecretRef,
		);
		expect(JSON.stringify(a)).toBe(JSON.stringify(b));
	});
});
