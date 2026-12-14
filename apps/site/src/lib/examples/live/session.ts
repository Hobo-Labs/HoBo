import { isJsonObject, parseJsonTree } from "../../json-inspect.js";
import { type Deployment, deploymentActions } from "./actions.js";
import { deployCloud } from "./cloud/index.js";
import { createGitHubSession } from "./github/index.js";
export function liveSession(
	origin: string,
	deploy = deployCloud,
	send = fetch,
) {
	const github = createGitHubSession({ returnUrl: origin + "/HoBo/examples/" });
	const records = new Map<string, Deployment>();
	let pending = false;
	const action = deploymentActions(records, deploy, send);
	return async (request: Request) => {
		for (const [key, { copy }] of records) {
			if (!(Date.parse(copy.expiresAt) > Date.now())) records.delete(key);
		}
		const path = new URL(request.url).pathname.slice("/api/live/".length);
		if (path.startsWith("github/")) return github.handle(request);
		if (request.method !== "POST") return new Response(null, { status: 405 });
		if (pending)
			return Response.json(
				{ error: "Finish the current step first." },
				{ status: 409 },
			);
		pending = true;
		try {
			const body = parseJsonTree(await request.text());
			if (!isJsonObject(body)) throw new Error("Invalid request.");
			return await action(path, body);
		} catch (error) {
			return Response.json(
				{
					error:
						error instanceof Error &&
						!(error instanceof SyntaxError) &&
						!(error instanceof TypeError)
							? error.message
							: "Couldn’t complete this request.",
				},
				{ status: 400 },
			);
		} finally {
			pending = false;
		}
	};
}
