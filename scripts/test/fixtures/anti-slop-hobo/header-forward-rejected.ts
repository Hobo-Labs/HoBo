type FetchHandler = (request: Request) => Promise<Response>;

export function meshRouter(
	handler: FetchHandler,
	env: Record<string, string>,
): typeof fetch {
	return async (input, init) => {
		const baseHeaders =
			input instanceof Request
				? new Headers(input.headers)
				: new Headers(init?.headers);
		const headers = new Headers(baseHeaders);
		for (const [key, value] of Object.entries(env))
			headers.set(`x-hobo-env-${key}`, value);
		const requestInit = { method: init?.method ?? "GET", headers };
		return handler(new Request("http://component.local/", requestInit));
	};
}

export const relayHeaders = (request: Request) =>
	fetch("http://private.local/", { headers: request.headers });

export const relayEntries = async (request: Request) =>
	fetch("http://private.local/", {
		headers: Object.fromEntries(request.headers.entries()),
	});

export const relaySpread = (req: { headers: Record<string, string> }) =>
	fetch("http://private.local/", {
		headers: { ...req.headers, accept: "*/*" },
	});
