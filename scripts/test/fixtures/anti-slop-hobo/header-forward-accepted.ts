declare function stripReservedHeaders(caller: Headers): Headers;
declare function mintReservedHeaders(
	caller: Headers,
	minted: Readonly<Record<string, string>>,
): Headers;

type FetchHandler = (request: Request) => Promise<Response>;
type HttpRequest = {
	readonly url: string;
	readonly headers: Record<string, string>;
};

export function meshRouter(
	handler: FetchHandler,
	env: Record<string, string>,
): typeof fetch {
	return async (input, init) => {
		const headers = mintReservedHeaders(
			input instanceof Request ? input.headers : new Headers(init?.headers),
			{ "x-hobo-bindle-env": JSON.stringify(env) },
		);
		return handler(new Request("http://component.local/", { headers }));
	};
}

export const relay = (request: Request) =>
	fetch("http://private.local/", {
		headers: stripReservedHeaders(request.headers),
	});

export const transport = (request: HttpRequest) =>
	fetch(request.url, { headers: { ...request.headers } });

export const withProof =
	(proof: string): typeof fetch =>
	(target, init) => {
		const headers = new Headers(init?.headers);
		headers.set("dpop", proof);
		return fetch(target, { ...init, headers });
	};
