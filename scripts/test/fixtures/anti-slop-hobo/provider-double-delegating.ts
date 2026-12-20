import { workerProxy } from "./support/worker.ts";

export const client = {
	fetch: (request: Request) => workerProxy.fetch(request),
};
export const probe = {
	fetch: () => Promise.resolve(new Response("tampered")),
};
