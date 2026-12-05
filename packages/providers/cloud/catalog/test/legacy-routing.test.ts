import { fromBinary } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import pact from "../contracts/routing-compatibility.pact.json" with {
	type: "json",
};
import { StoredRoutingProviderSchema } from "../src/_generated/routing_pb.js";
import { resolveLegacyRoutingProvider } from "../src/legacy-routing.js";

describe("persisted routing provider IDs", () => {
	it.each([
		[1, "simple"],
		[2, "cloudflare"],
		[3, "funnel"],
		[4, "vercel"],
		[5, "lakebed"],
		[6, "other"],
	] as const)("reads historical wire value %i and its ProtoJSON name", (legacyProvider, id) => {
		expect(
			resolveLegacyRoutingProvider({ legacyProvider, providerId: "" }),
		).toBe(id);
		expect(
			resolveLegacyRoutingProvider({
				provider: `PROVIDER_KIND_${id.toUpperCase()}`,
			}),
		).toBe(id);
	});

	it("retains a custom ID and refuses unknown or contradictory historical data", () => {
		expect(
			resolveLegacyRoutingProvider({
				legacyProvider: 0,
				providerId: "@example/co-op",
			}),
		).toBe("@example/co-op");
		expect(() =>
			resolveLegacyRoutingProvider({ legacyProvider: 42, providerId: "" }),
		).toThrow();
		expect(() =>
			resolveLegacyRoutingProvider({
				legacyProvider: 4,
				providerId: "unrelated",
			}),
		).toThrow();
	});
});

describe("stored routing contract", () => {
	it("reads the provider fields in binary TrafficRoutingApplyResult records", () => {
		const historical = fromBinary(
			StoredRoutingProviderSchema,
			Uint8Array.of(0x10, 4),
		);
		expect(resolveLegacyRoutingProvider(historical)).toBe("vercel");
		const current = fromBinary(
			StoredRoutingProviderSchema,
			Uint8Array.of(0x42, 3, 108, 97, 98),
		);
		expect(resolveLegacyRoutingProvider(current)).toBe("lab");
	});

	it.each(pact.interactions)("$description", ({ request, response }) => {
		const providerId = resolveLegacyRoutingProvider(request.contents.content);
		expect({ providerId }).toEqual(response[0]?.contents.content);
	});
});
