/// <reference lib="webworker" />
import { forwardPath, injectShim, locationInApp } from "./paths.js";
import {
	forwardedHeaders,
	type ProxyReply,
	type ProxyRequest,
	portOffer,
	portRequest,
} from "./protocol.js";

declare const self: ServiceWorkerGlobalScope;

const prefix = new URL("./", self.location.href).pathname;
let host: MessagePort | undefined;
const waiting = new Set<{
	resolve(port: MessagePort): void;
	timer: ReturnType<typeof setTimeout>;
}>();

self.addEventListener("install", () => void self.skipWaiting());
self.addEventListener("activate", (event) =>
	event.waitUntil(self.clients.claim()),
);
self.addEventListener("message", (event) => {
	const port = event.ports[0];
	if (event.data !== portOffer || !port) return;
	host = port;
	for (const waiter of waiting) {
		clearTimeout(waiter.timer);
		waiter.resolve(port);
	}
	waiting.clear();
});

async function hostPort() {
	if (host) return host;
	return new Promise<MessagePort>((resolve, reject) => {
		const waiter = {
			resolve,
			timer: setTimeout(() => {
				waiting.delete(waiter);
				reject(new Error("Nod is not running in this browser."));
			}, 8000),
		};
		waiting.add(waiter);
		void self.clients
			.matchAll({ type: "window", includeUncontrolled: true })
			.then((clients) => {
				if (!waiting.has(waiter)) return;
				for (const client of clients) client.postMessage(portRequest);
			})
			.catch((error) => {
				if (!waiting.delete(waiter)) return;
				clearTimeout(waiter.timer);
				reject(error);
			});
	});
}

function unavailable(message: string) {
	return new Response(
		`<!doctype html><meta charset="utf-8"><title>Nod</title><p style="font:16px system-ui;margin:2rem">${message} Return to the page where you ran it and start it again.</p>`,
		{ status: 503, headers: { "content-type": "text/html; charset=utf-8" } },
	);
}

async function proxy(request: Request, path: string, navigate: boolean) {
	const port = await hostPort().catch(() => undefined);
	if (!port) return unavailable("Nod is not running.");
	const body =
		request.method === "GET" || request.method === "HEAD"
			? null
			: await request.arrayBuffer();
	const channel = new MessageChannel();
	const message: ProxyRequest = {
		method: request.method,
		path,
		headers: forwardedHeaders(
			request.headers,
			request.mode !== "no-cors" &&
				new URL(request.url).origin === self.location.origin,
			navigate,
		),
		body,
	};
	port.postMessage(message, body ? [channel.port2, body] : [channel.port2]);
	return new Promise<Response>((resolve) => {
		let controller: ReadableStreamDefaultController<Uint8Array>;
		let started = false;
		let finished = false;
		const streamIdleTimeoutMs = 300_000;
		let timer: ReturnType<typeof setTimeout>;
		function finish() {
			if (finished) return false;
			finished = true;
			clearTimeout(timer);
			channel.port1.close();
			return true;
		}
		function armTimeout(delay: number) {
			clearTimeout(timer);
			timer = setTimeout(() => {
				if (!finish()) return;
				if (host === port) host = undefined;
				if (started) controller.error(new Error("Nod stopped responding."));
				else resolve(unavailable("Nod stopped responding."));
			}, delay);
		}
		const stream = new ReadableStream<Uint8Array>({
			start(start) {
				controller = start;
			},
			cancel() {
				finish();
			},
		});
		armTimeout(60000);
		channel.port1.onmessage = ({ data }: MessageEvent<ProxyReply>) => {
			if (finished) return;
			try {
				if (data.type === "head") {
					started = true;
					const headers = new Headers(data.headers);
					const headResponse = new Response(null, {
						status: data.status,
						headers,
					});
					const location = headers.get("location");
					if (location && data.status >= 300 && data.status < 400) {
						const response = Response.redirect(
							new URL(locationInApp(location, prefix), self.location.origin)
								.href,
							data.status === 301 || data.status === 308 ? data.status : 302,
						);
						finish();
						return resolve(response);
					}
					const empty =
						data.status === 204 || data.status === 205 || data.status === 304;
					if (empty) {
						finish();
						return resolve(headResponse);
					}
					armTimeout(streamIdleTimeoutMs);
					const html = headers.get("content-type")?.startsWith("text/html");
					if (navigate && html) {
						headers.delete("content-length");
						return resolve(
							new Response(stream)
								.text()
								.then(
									(page) =>
										new Response(injectShim(page, prefix), {
											status: data.status,
											headers,
										}),
								)
								.catch(() => unavailable("Nod stopped responding.")),
						);
					}
					resolve(new Response(stream, { status: data.status, headers }));
				} else if (data.type === "chunk") {
					armTimeout(streamIdleTimeoutMs);
					controller.enqueue(data.bytes);
				} else if (data.type === "end") {
					finish();
					controller.close();
				} else {
					finish();
					if (!started) resolve(unavailable(data.message));
					else controller.error(new Error(data.message));
				}
			} catch {
				if (!finish()) return;
				if (started)
					controller.error(new Error("Nod sent an invalid response."));
				resolve(unavailable("Nod sent an invalid response."));
			}
		};
	});
}

self.addEventListener("fetch", (event) => {
	const url = new URL(event.request.url);
	if (url.origin !== self.location.origin) return;
	if (url.pathname === `${prefix}sw.js`) return;
	const forward = forwardPath(url, prefix, event.request.mode === "navigate");
	if (!forward) return;
	event.respondWith(proxy(event.request, forward.path, forward.navigate));
});
