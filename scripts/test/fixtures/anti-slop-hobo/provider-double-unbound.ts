import { expect } from "vitest";

const local = {
	fetch: (request: Request) => Promise.resolve(new Response(request.url)),
};
const service = {
	fetch: () => Promise.resolve(new Response("panel")),
};

export const client = {
	fetch: (request: Request) => local.fetch(request),
	transport: service,
};
export const asserted = {
	fetch: (request: Request) => {
		expect(request.url).toBe("https://api.example.test/");
		return Promise.resolve(new Response("{}"));
	},
};
