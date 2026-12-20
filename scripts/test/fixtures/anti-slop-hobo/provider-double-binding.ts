const service = {
	fetch: () => Promise.resolve(new Response("panel")),
};

export const environment = {
	HOBO_RESOURCE_0: { fetch: () => Promise.resolve(new Response("panel")) },
	HOBO_RESOURCE_1: service,
};
