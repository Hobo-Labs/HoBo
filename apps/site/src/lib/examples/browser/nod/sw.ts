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
let waiting: ((port: MessagePort) => void)[] = [];

self.addEventListener("install", () => void self.skipWaiting());
self.addEventListener("activate", (event) =>
	event.waitUntil(self.clients.claim()),
);
self.addEventListener("message", (event) => {
	const port = event.ports[0];
	if (event.data !== portOffer || !port) return;
	host = port;
	for (const resolve of waiting) resolve(port);
	waiting = [];
});

async function hostPort() {
	if (host) return host;
	const offered = new Promise<MessagePort>((resolve, reject) => {
		waiting.push(resolve);
		setTimeout(
			() => reject(new Error("Nod is not running in this browser.")),
			8000,
		);
	});
	for (const client of await self.clients.matchAll({
		type: "window",
		includeUncontrolled: true,
	}))
		client.postMessage(portRequest);
	return offered;
}

function unavailable(message: string) {
	return new Response(
		`<!doctype html><meta charset="utf-8"><title>Nod</title><p style="font:16px system-ui;margin:2rem">${message} Return to the HoBo examples page to start it.</p>`,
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
		const stream = new ReadableStream<Uint8Array>({
			start(start) {
				controller = start;
			},
			cancel() {
				channel.port1.close();
			},
		});
		let started = false;
		const timer = setTimeout(() => {
			if (started) return;
			host = undefined;
			channel.port1.close();
			resolve(unavailable("Nod stopped responding."));
		}, 60000);
		channel.port1.onmessage = ({ data }: MessageEvent<ProxyReply>) => {
			if (data.type === "head") {
				started = true;
				clearTimeout(timer);
				const headers = new Headers(data.headers);
				const location = headers.get("location");
				if (location && data.status >= 300 && data.status < 400)
					return resolve(
						Response.redirect(
							new URL(locationInApp(location, prefix), self.location.origin)
								.href,
							data.status === 301 || data.status === 308 ? data.status : 302,
						),
					);
				const html = headers.get("content-type")?.startsWith("text/html");
				if (navigate && html) {
					headers.delete("content-length");
					return resolve(
						new Response(stream).text().then(
							(page) =>
								new Response(injectShim(page, prefix), {
									status: data.status,
									headers,
								}),
						),
					);
				}
				const empty = data.status === 204 || data.status === 304;
				resolve(
					new Response(empty ? null : stream, { status: data.status, headers }),
				);
			} else if (data.type === "chunk") controller.enqueue(data.bytes);
			else if (data.type === "end") {
				controller.close();
				channel.port1.close();
			} else {
				clearTimeout(timer);
				if (!started) resolve(unavailable(data.message));
				else controller.error(new Error(data.message));
				channel.port1.close();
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
