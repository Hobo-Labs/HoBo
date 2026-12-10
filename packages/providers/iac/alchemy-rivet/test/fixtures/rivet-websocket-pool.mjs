import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DurableObject } from "@alchemy.run/rivet";
import { bindle, sessionReplay } from "@hobo/bindles";
import { instantiateBindleWebSocketApplication } from "@hobo/runtime-core/bindle-websocket-application";
import { createBindleWebSocketWitHostForDefinition } from "@hobo/runtime-core/websocket-wit-host";
import * as Effect from "effect/Effect";
import { bindRivetWebSocketCallbacks } from "../../src/rivet-websocket-component.js";

const require = createRequire(import.meta.url);
const root = dirname(require.resolve("@alchemy.run/rivet/package.json"));
const { bootstrap } = await import(
	pathToFileURL(join(root, "lib/internal/Bootstrap.js")).href
);
let next = 0;
const componentDirectory = process.env.HOBO_TEST_WEBSOCKET_COMPONENT;
if (!componentDirectory) throw new Error("WebSocket component is required");
const { instantiate } = await import(
	pathToFileURL(join(componentDirectory, "guest.js")).href
);
const instance = Effect.promise(async () => {
	const definition = bindle("chat", (b) => ({
		websocket: b
			.websocket()
			.allow("accept", "send", "subscribe", "broadcast")
			.with(sessionReplay({ enabled: false })),
	}));
	const host = createBindleWebSocketWitHostForDefinition(
		definition,
		"websocket",
		{
			scope: "local-activation",
			limits: {
				connections: 4,
				topicsPerConnection: 2,
				frameBytes: 100,
				inFlight: 4,
				sendTimeoutMs: 2000,
			},
		},
	);
	const factory = (imports) =>
		instantiate(
			async (name) =>
				WebAssembly.compile(await readFile(join(componentDirectory, name))),
			imports,
		);
	const digest = `sha256:${createHash("sha256")
		.update(await readFile(join(dirname(componentDirectory), "guest.wasm")))
		.digest("hex")}`;
	const started = await instantiateBindleWebSocketApplication(host, {
		component: {
			digest,
			imports: ["hobo:websocket/sockets@0.1.0"],
			instantiate: factory,
		},
		verify: (candidate, selected) =>
			candidate.digest === digest &&
			candidate.instantiate === factory &&
			selected === host.wit,
		callbacks: { inFlight: 4, timeoutMs: 2000 },
	});
	if (started.status !== "started")
		throw new Error(`WebSocket component startup: ${started.status}`);
	const sockets = bindRivetWebSocketCallbacks(host, started.callbacks);
	return {
		fetch: Effect.gen(function* () {
			const accepted = yield* sockets.accept(`connection-${++next}`, {
				path: "/",
			});
			if (accepted.admission.result.kind === "attached") {
				if (accepted.callback?.tag !== "handled")
					throw new Error("component rejected socket");
			}
			return accepted.admission.response;
		}),
		webSocketMessage: (socket, message) =>
			Effect.gen(function* () {
				const outcome = yield* sockets.message(socket, message);
				if (outcome.tag !== "handled")
					throw new Error("component rejected message");
			}),
		webSocketClose: (socket, code, reason, clean) =>
			sockets.close(socket, { code, reason, clean }).pipe(Effect.asVoid),
		webSocketError: (socket) =>
			sockets
				.close(socket, { code: 1006, reason: "", clean: false })
				.pipe(Effect.asVoid),
	};
});
globalThis.__ALCHEMY_RUNTIME__ = true;
const WebSocketObject = DurableObject()(
	"websocket",
	{ main: import.meta.url },
	Effect.succeed(instance),
);
await bootstrap([WebSocketObject]);
