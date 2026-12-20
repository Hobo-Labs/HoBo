import type { HttpTransport } from "./support/transport.ts";

function answer(url: string): Response {
	return new Response(url);
}

export function worldFetch(): typeof fetch {
	return async (input) => answer(String(input));
}
export const worldTransport = (): HttpTransport => async (call) =>
	answer(call.url);
export function always(response: Response): typeof fetch {
	return async () => response;
}
