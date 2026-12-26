import type { APIRoute } from "astro";

import { loadExamplesCatalog } from "../../lib/examples/catalog.js";
import { deployExecution } from "../../lib/examples/execution.js";

export const prerender = true;

export const GET: APIRoute = async () => {
	const catalog = await loadExamplesCatalog();
	return new Response(
		JSON.stringify(
			catalog.map((example) => ({
				...example,
				execution: deployExecution[example.deployKind],
			})),
		),
		{ headers: { "content-type": "application/json; charset=utf-8" } },
	);
};
