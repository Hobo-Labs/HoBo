import type { APIRoute } from "astro";

import { publishedCatalog } from "../../lib/examples/app-listings.js";

export const prerender = true;

export const GET: APIRoute = async () =>
	new Response(JSON.stringify(await publishedCatalog()), {
		headers: { "content-type": "application/json; charset=utf-8" },
	});
