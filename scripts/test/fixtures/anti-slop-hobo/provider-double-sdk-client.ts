import { createClient, setupTest } from "provider-sdk";

const live = createClient({ endpoint: "http://127.0.0.1:6420" });
const store = live.store;
const { client } = await setupTest();
const handle = client.store.getForId("actor");
let lazy: ReturnType<typeof createClient> | undefined;

export const forwarded = {
	fetch: (path: string, init: RequestInit) =>
		store.getForId("actor").fetch(path, init),
};
export const destructured = {
	fetch: (path: string, init: RequestInit) => handle.fetch(path, init),
};
export const inline = {
	fetch: (path: string, init: RequestInit) =>
		createClient({ endpoint: "http://127.0.0.1:6420" })
			.store.getForId("actor")
			.fetch(path, init),
};
export const reassigned = {
	fetch: (path: string, init: RequestInit) => {
		lazy ??= createClient({ endpoint: "http://127.0.0.1:6420" });
		return lazy.store.getForId("actor").fetch(path, init);
	},
};
