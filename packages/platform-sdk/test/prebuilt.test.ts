import { yard } from "@hobo/yards/catalog";
import { registerProviderYard } from "@hobo-labs/platform-sdk/orchestration";
import {
	deployment,
	service,
} from "@hobo-labs/platform-sdk/providers/kubernetes";
import {
	createPrebuiltCatalog,
	prebuiltCatalog,
} from "@hobo-labs/platform-sdk/providers/prebuilt";
import { expect, it } from "vitest";

function offline(): never {
	throw new Error(
		"Discovery must not resolve credentials or execute a mapping.",
	);
}

it("exposes just the registered prebuilt products and rejects a shadowing plugin", () => {
	const binding = deployment();
	const other = service();
	const { productId } = binding;
	if (!productId || !other.productId)
		throw new Error("Expected named products");
	const site = registerProviderYard(
		yard("blue", {
			provider: "kubernetes",
			bindings: [binding, other],
			properties: { apiServerUrl: "https://api.example" },
		}),
		{ providers: offline, mappings: { container: { build: offline } } },
	);
	const registry = prebuiltCatalog(site)(offline, offline);
	expect(registry.get(productId)?.read).toBeTypeOf("function");
	expect(registry.get(other.productId)).toBeUndefined();
	expect(() =>
		createPrebuiltCatalog([
			{
				providerId: "plugin",
				products: [productId],
				registry: offline,
			},
		]),
	).toThrow(/Ambiguous/);
});
