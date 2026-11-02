// HoBo PWA service worker. Scope: the Pages base path (/HoBo/).
// Navigations are network-first (docs must not go stale), falling back to the
// cached page and then the cached start page when offline. Same-origin static
// assets are stale-while-revalidate. Cross-origin requests are never touched.
const CACHE = "hobo-pwa-v1";
const SCOPE = new URL(self.registration.scope).pathname;
const PRECACHE = [SCOPE, `${SCOPE}manifest.webmanifest`, `${SCOPE}favicon.svg`];

self.addEventListener("install", (event) => {
	event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		caches
			.keys()
			.then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
			.then(() => self.clients.claim()),
	);
});

self.addEventListener("fetch", (event) => {
	const { request } = event;
	if (request.method !== "GET") return;
	const url = new URL(request.url);
	if (url.origin !== self.location.origin || !url.pathname.startsWith(SCOPE)) return;
	if (request.mode === "navigate") {
		event.respondWith(
			fetch(request)
				.then((response) => {
					const copy = response.clone();
					caches.open(CACHE).then((cache) => cache.put(request, copy));
					return response;
				})
				.catch(() => caches.match(request).then((hit) => hit ?? caches.match(SCOPE))),
		);
		return;
	}
	event.respondWith(
		caches.open(CACHE).then((cache) =>
			cache.match(request).then((hit) => {
				const network = fetch(request)
					.then((response) => {
						if (response.ok) cache.put(request, response.clone());
						return response;
					})
					.catch(() => hit);
				return hit ?? network;
			}),
		),
	);
});
