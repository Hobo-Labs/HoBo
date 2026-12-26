import { registerHooks } from "node:module";

const networkModule =
	/^(?:node:)?(?:child_process|cluster|dgram|dns|http|http2|https|inspector|net|tls|worker_threads)(?:\/|$)|^undici$/u;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (networkModule.test(specifier))
			throw new Error(`Offline replay loaded ${specifier}`);
		return nextResolve(specifier, context);
	},
});

for (const name of ["fetch", "WebSocket", "EventSource"])
	Reflect.deleteProperty(globalThis, name);
