import { parseManifest } from "@hobo/bindles";
import type { PlannerRegistry } from "../../src/registry/catalog.js";

export const registry: PlannerRegistry = {
	catalogHash: "sha256:test",
	providers: () => ["self"],
	definitions: () => [
		{
			port: "kv",
			id: "kv",
			providerId: "self",
			features: [],
			regions: ["eu"],
			specificity: 1,
			priority: 1,
			cost: {
				sku: "local",
				marginalPrice: "0",
				unit: "hour",
				pricingStatus: "verified-zero",
			},
			satisfies: (request) =>
				request.port === "kv" ? { kind: "full" } : { kind: "none" },
		},
	],
};

export function bindle(port: string, names: readonly string[] = ["sessions"]) {
	return parseManifest({
		schema: "hobo.manifest/v1",
		componentHost: { kind: "wasmtime", version: "1.0.0" },
		resources: Object.fromEntries(
			names.map((name) => [name, { type: "data.v1", port }]),
		),
	});
}
