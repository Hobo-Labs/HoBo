export const options = {
	fetchImpl: async () => {
		throw new Error("must not fetch");
	},
};
export default {
	fetch: async (request: Request) => new Response(request.url),
};
