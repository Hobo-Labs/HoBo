export const workerProxy = {
	fetch(request: Request): Promise<Response> {
		return Promise.resolve(new Response(request.url));
	},
};

export interface RequestHandler {
	handle(request: Request): Response;
}

export function createHandler(): RequestHandler {
	return { handle: (request) => new Response(request.url) };
}

export function createRequestHandler(): (request: Request) => Response {
	return (request) => new Response(request.url);
}

export function fetch(url: string): Promise<Response> {
	return Promise.resolve(new Response(url));
}
