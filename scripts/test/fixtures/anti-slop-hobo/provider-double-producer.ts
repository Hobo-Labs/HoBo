import { createHandler } from "./support/worker.ts";

const setup = createHandler();

export const client = {
	fetch: (url: string, init?: RequestInit) =>
		setup.handle(new Request(url, init)),
};
export const entrypoint = {
	get fetch() {
		return () => new Response("unexpected");
	},
};
