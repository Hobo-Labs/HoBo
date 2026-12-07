import { PlatformDeclaration } from "@alchemy.run/rivet/DurableObject";
import { PoolHost } from "@alchemy.run/rivet/Host";
import { bindle } from "@hobo/bindles";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it, vi } from "vitest";
import { createRivetWebSocketDurableObject } from "../src/rivet-websocket-durable-object.js";

function options() {
	return {
		id: "chat",
		main: "/workspace/chat.js",
		pool: Layer.succeed(PoolHost, {
			deployExternal: () => Effect.void,
			deployCrate: () => Effect.void,
		}),
		definition: bindle("chat", (b) => ({
			websocket: b.websocket().allow("accept"),
		})),
		applicationName: "websocket",
		limits: {
			connections: 2,
			topicsPerConnection: 2,
			frameBytes: 100,
			inFlight: 2,
			sendTimeoutMs: 1000,
		},
		callbackLimits: { inFlight: 2, timeoutMs: 1000 },
		component: {
			digest: `sha256:${"a".repeat(64)}`,
			imports: ["hobo:websocket/sockets@0.1.0"],
			instantiate: async () => ({}),
		},
		verify: () => true,
		nextConnection: () => ({ id: "first", metadata: { path: "/" } }),
		observe: () => {},
	};
}

it("constructs a native Alchemy DurableObject declaration", () => {
	const object = createRivetWebSocketDurableObject(options());
	expect(object.LogicalId).toBe("chat");
	expect(
		Object.getOwnPropertyDescriptor(object, PlatformDeclaration)?.value,
	).toBeDefined();
});

it("rejects accessor-backed component metadata without executing it", () => {
	const input = options();
	const getter = vi.fn(() => input.component.digest);
	Object.defineProperty(input.component, "digest", {
		enumerable: true,
		get: getter,
	});
	expect(() => createRivetWebSocketDurableObject(input)).toThrow(
		"rivet_websocket.invalid_component",
	);
	expect(getter).not.toHaveBeenCalled();
});

it("rejects proxy-backed component metadata without reading it", () => {
	const input = options();
	const get = vi.fn(() => {
		throw new Error("must not execute");
	});
	input.component = new Proxy(input.component, { get });
	expect(() => createRivetWebSocketDurableObject(input)).toThrow(
		"rivet_websocket.invalid_component",
	);
	expect(get).not.toHaveBeenCalled();
});
