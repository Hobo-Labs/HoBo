import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { WebSocket } from "@alchemy.run/rivet";
import { createWebSocketWitHost } from "@hobo/runtime-core/websocket-wit-host";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vitest";
import { bindRivetWebSocketComponent } from "../src/rivet-websocket-component.js";

const require = createRequire(import.meta.url);
const rivetRoot = dirname(require.resolve("@alchemy.run/rivet/package.json"));
const { PendingWebSocket } = await import(
	pathToFileURL(join(rivetRoot, "lib/internal/Sockets.js")).href
);

function socket(): WebSocket {
	return {
		tags: [],
		send: () => Effect.void,
		close: () => Effect.void,
		serializeAttachment: () => {},
		deserializeAttachment: () => null,
	};
}

it("dispatches one close callback, fences late messages, and releases admission", async () => {
	const host = createWebSocketWitHost({
		scope: "instance",
		limits: {
			connections: 1,
			topicsPerConnection: 1,
			frameBytes: 100,
			inFlight: 2,
			sendTimeoutMs: 1000,
		},
		allow: ["accept"],
	});
	const first = socket();
	const next = socket();
	let entered!: () => void;
	const enteredClose = new Promise<void>((resolve) => {
		entered = resolve;
	});
	let finish!: () => void;
	const closePending = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const onClose = vi.fn(async () => {
		entered();
		await closePending;
		return { tag: "handled" } as const;
	});
	const component = bindRivetWebSocketComponent(
		host,
		{
			onOpen: async () => ({ tag: "handled" }),
			onMessage: async () => ({ tag: "handled" }),
			onClose,
		},
		{ inFlight: 2, timeoutMs: 1000 },
	);
	const accept = (id: string, native: WebSocket) =>
		Effect.runPromise(
			component
				.accept(id, { path: "/" })
				.pipe(
					Effect.provideService(PendingWebSocket, {
						accept: () => Effect.succeed(native),
					}),
				),
		);
	const accepted = await accept("first", first);
	expect(accepted.admission.result.kind).toBe("attached");
	expect(accepted.callback).toEqual({ tag: "handled" });
	const closing = Effect.runPromise(
		component.close(first, { code: 1000, reason: "", clean: true }),
	);
	await enteredClose;
	expect(await Effect.runPromise(component.message(first, "late"))).toEqual({
		tag: "rejected",
		val: "closed",
	});
	expect(
		await Effect.runPromise(
			component.close(first, { code: 1000, reason: "", clean: true }),
		),
	).toEqual({ tag: "rejected", val: "closed" });
	expect((await accept("next", next)).admission.result.kind).toBe(
		"capacity-exceeded",
	);
	finish();
	expect(await closing).toEqual({ tag: "handled" });
	expect(onClose).toHaveBeenCalledTimes(1);
	expect((await accept("next", next)).admission.result.kind).toBe("attached");
});
