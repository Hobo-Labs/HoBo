import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
import { configureYard, defineStation, isProviderYard } from "../src/index.js";
import { yard } from "../src/inventory.js";
import { withEndpoint } from "./provider-fixture.js";

const catalog = yard("team", { provider: "team" });

it("carries its SDK resource mapping and layer through Station by identity", () => {
	const configured = withEndpoint(catalog);
	const [registered] = defineStation("station", { yards: [configured] }).yards;
	expect(registered).toBe(configured);
	expect(registered?.mappings.api).toBe(configured.mappings.api);
	expect(
		Effect.isEffect(configured.mappings.api.build("https://team.example")),
	).toBe(true);
	expect(Layer.isLayer(configured.providers())).toBe(true);
	expect(isProviderYard(catalog)).toBe(false);
	expect(isProviderYard(JSON.parse(JSON.stringify(configured)))).toBe(false);
});

it("requires an Effect Layer from the provider factory", () => {
	const configured = configureYard(catalog, {
		mappings: withEndpoint(catalog).mappings,
		// @ts-expect-error
		providers: () => 42,
	});
	expect(() => configured.providers()).toThrow(/Effect Layer/u);
});

it("rejects an empty mapping table", () => {
	expect(() =>
		configureYard(catalog, { mappings: {}, providers: () => Layer.empty }),
	).toThrow(/executable implementation/u);
});

export function invalidPrimitiveMappings() {
	const team = withEndpoint(catalog);
	configureYard({
		name: "unconfigured",
		mappings: team.mappings,
		// @ts-expect-error
		providers: () => Layer.empty,
	});
	configureYard(catalog, {
		// @ts-expect-error
		mappings: { api: { build: () => "inert" } },
		providers: () => Layer.empty,
	});
	configureYard(catalog, {
		// @ts-expect-error
		mappings: { api: { build: () => Promise.resolve("inert") } },
		providers: () => Layer.empty,
	});
	configureYard(catalog, {
		// @ts-expect-error
		mappings: { api: { build: () => Effect.succeed("inert") } },
		providers: () => Layer.empty,
	});
	// @ts-expect-error
	defineStation("station", { yards: [catalog] });
}
