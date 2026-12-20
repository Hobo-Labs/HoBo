import type { HttpTransport } from "./support/transport.ts";

export function recording(
	inner: HttpTransport,
	seen: unknown[],
): HttpTransport {
	return async (request) => {
		const response = await inner(request);
		seen.push(response);
		return response;
	};
}
export const clientFetch =
	(fixture: { handle(request: Request): Promise<Response> }): typeof fetch =>
	async (input, init) =>
		fixture.handle(new Request(input, init));
