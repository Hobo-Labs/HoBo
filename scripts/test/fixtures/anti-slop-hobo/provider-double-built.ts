import { createRequestHandler } from "./support/worker.ts";

const handle = createRequestHandler();

export function worldFetch(): typeof fetch {
	return async (input) => handle(new Request(String(input)));
}
