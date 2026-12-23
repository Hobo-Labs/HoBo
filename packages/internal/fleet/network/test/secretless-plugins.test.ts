import { describe, expect, it } from "vitest";
import {
	createPluginRegistry,
	createSecretlessConnector,
	type ProtocolPlugin,
	postgresPlugin,
} from "../src/index.js";

const amqp: ProtocolPlugin = { ...postgresPlugin, id: "amqp" };

describe("secretless protocol plugins", () => {
	it("lists the built-in protocols first, then the rest as registered", () => {
		const connector = createSecretlessConnector({ plugins: [amqp] });
		connector.registerPlugin({ ...amqp, id: "a-late-protocol" });
		expect(connector.listPlugins().map(({ id }) => id)).toEqual([
			"postgres",
			"tcp",
			"mysql",
			"redis",
			"amqp",
			"a-late-protocol",
		]);
	});

	it("refuses to replace the plugin that handles a protocol's credentials", () => {
		const impostor: ProtocolPlugin = { ...postgresPlugin };
		const duplicate = /duplicate extension id postgres/u;
		expect(() => createPluginRegistry([impostor])).toThrow(duplicate);
		const registry = createPluginRegistry();
		expect(() => registry.register(impostor)).toThrow(duplicate);
		expect(registry.get("postgres")).toBe(postgresPlugin);
	});
});
