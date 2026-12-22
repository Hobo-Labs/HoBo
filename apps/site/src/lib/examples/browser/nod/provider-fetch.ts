import { isJsonString, type JsonValue, parseJsonObject } from "@hobo/core/json";
import { chatError } from "./chat-wire.js";
import {
	type ModelConnection,
	type ProviderTag,
	providerNames,
} from "./models.js";

const origins = {
	kilo: "https://api.kilo.ai",
	anthropic: "https://api.anthropic.com",
	openai: "https://api.openai.com",
	openrouter: "https://openrouter.ai",
	vercel: "https://ai-gateway.vercel.sh",
} satisfies Record<ProviderTag, string>;

const inference = {
	kilo: ["/api/gateway/chat/completions"],
	anthropic: ["/v1/messages"],
	openai: ["/v1/responses", "/v1/chat/completions"],
	openrouter: ["/api/v1/chat/completions", "/api/v1/responses"],
	vercel: [
		"/v1/messages",
		"/v1/responses",
		"/v1/chat/completions",
		"/v4/ai/language-model",
	],
} satisfies Record<ProviderTag, string[]>;
const gatewayCatalog = "/coding-agent/v1/models";

const passed =
	/^(accept|content-type|anthropic-(version|beta)|ai-gateway-(auth-method|protocol-version)|ai-(language-)?model-.+)$/;

export function providerFetch(
	{ tag, key }: ModelConnection,
	fetcher: typeof fetch,
): typeof fetch {
	return (input, init) => {
		const request = new Request(input, init);
		const headers = new Headers();
		request.headers.forEach((value, name) => {
			if (passed.test(name)) headers.set(name, value);
		});
		if (!key) headers.delete("authorization");
		else if (tag === "anthropic") {
			headers.set("x-api-key", key);
			headers.set("anthropic-dangerous-direct-browser-access", "true");
		} else headers.set("authorization", `Bearer ${key}`);
		return fetcher(request.url, {
			method: request.method,
			headers,
			body: init?.body,
			signal: request.signal,
			credentials: "omit",
			redirect: "error",
			referrerPolicy: "no-referrer",
		});
	};
}

function namedModel(request: Request, body: string): JsonValue | undefined {
	const header = request.headers.get("ai-language-model-id");
	return header ?? parseJsonObject(body).model;
}

export async function relayToProvider(
	request: Request,
	path: string,
	connections: readonly ModelConnection[],
	fetcher: typeof fetch,
): Promise<Response> {
	const [tag = "", ...rest] = path.split("/");
	const connection = connections.find((item) => item.tag === tag);
	if (!connection?.key || connection.endpoint)
		return chatError(401, "Add a key for this provider in HoBo.");
	const target = `/${rest.join("/")}`;
	const url = origins[connection.tag] + target + new URL(request.url).search;
	const send = providerFetch(connection, fetcher);
	if (request.method === "GET" && tag === "vercel" && target === gatewayCatalog)
		return passBack(await send(url, { signal: request.signal }));
	if (request.method !== "POST" || !inference[connection.tag].includes(target))
		return chatError(404, "HoBo only passes on model requests.");
	const body = await request.text();
	const model = namedModel(request, body);
	if (model !== connection.model)
		return chatError(
			403,
			`HoBo stopped a request for ${isJsonString(model) ? model : "an unnamed model"}. ${providerNames[connection.tag]} is set up for ${connection.model}.`,
		);
	return passBack(
		await send(url, {
			method: "POST",
			headers: request.headers,
			body,
			signal: request.signal,
		}),
	);
}

function passBack(response: Response) {
	const type = response.headers.get("content-type") ?? "application/json";
	return new Response(response.body, {
		status: response.status,
		headers: { "content-type": type },
	});
}
