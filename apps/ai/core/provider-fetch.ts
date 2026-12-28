import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import { chatError } from "./chat-wire.js";
import {
	keylessServer,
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

const languageModelPath = "/v4/ai/language-model";
const inference = {
	kilo: ["/api/gateway/chat/completions"],
	anthropic: ["/v1/messages"],
	openai: ["/v1/responses", "/v1/chat/completions"],
	openrouter: ["/api/v1/chat/completions", "/api/v1/responses"],
	vercel: [
		"/v1/messages",
		"/v1/responses",
		"/v1/chat/completions",
		languageModelPath,
	],
} satisfies Record<ProviderTag, string[]>;
const gatewayCatalog = "/coding-agent/v1/models";

const passed =
	/^(accept|content-type|anthropic-(version|beta)|ai-gateway-(auth-method|protocol-version)|ai-(language-)?model-.+)$/;

export function providerFetch(
	{ tag, key, endpoint }: ModelConnection,
	fetcher: typeof fetch,
): typeof fetch {
	return (input, init) => {
		const request = new Request(input, init);
		const headers = new Headers();
		request.headers.forEach((value, name) => {
			if (passed.test(name)) headers.set(name, value);
		});
		if (!key || (endpoint && keylessServer(key, endpoint)))
			headers.delete("authorization");
		else if (tag === "anthropic") {
			headers.set("x-api-key", key);
			headers.set("anthropic-dangerous-direct-browser-access", "true");
		} else headers.set("authorization", `Bearer ${key}`);
		return fetcher(request.url, {
			method: request.method,
			headers,
			body: init?.body ?? null,
			signal: request.signal,
			credentials: "omit",
			redirect: "error",
			referrerPolicy: "no-referrer",
		});
	};
}

const content = new Set([
	"messages",
	"input",
	"prompt",
	"system",
	"instructions",
	"metadata",
	"schema",
	"inputSchema",
	"input_schema",
]);

function modelsIn(value: JsonValue | undefined, named = false): JsonValue[] {
	if (isJsonArray(value)) return value.flatMap((item) => modelsIn(item, named));
	if (isJsonObject(value)) {
		const ownTool = !isJsonString(value.type) || value.type === "function";
		return Object.entries(value).flatMap(([name, item]) =>
			content.has(name) || (name === "parameters" && ownTool)
				? []
				: modelsIn(item, /model|fallback/i.test(name)),
		);
	}
	return named && isJsonString(value) ? [value] : [];
}

const extras = (body: JsonObject) =>
	[body.tools, body.plugins].flatMap((list) =>
		(isJsonArray(list) ? list : []).flatMap((item) => {
			if (!isJsonObject(item)) return [];
			if (list === body.plugins) return [item.id ?? null];
			return isJsonString(item.type) && item.type.includes(":")
				? [item.type]
				: [];
		}),
	);

function requestedModels(request: Request, target: string, body: JsonObject) {
	const main =
		target === languageModelPath
			? request.headers.get("ai-language-model-id")
			: body.model;
	return [main ?? null, ...modelsIn(body), ...extras(body)];
}

export async function relayToProvider(
	request: Request,
	path: string,
	connections: readonly ModelConnection[],
	fetcher: typeof fetch,
	hosted = false,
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
	const generation =
		hosted &&
		tag === "openai" &&
		["/v1/embeddings", "/v1/images/generations", "/v1/audio/speech"].includes(
			target,
		);
	if (
		request.method !== "POST" ||
		!(generation || inference[connection.tag].includes(target))
	)
		return chatError(404, "HoBo only passes on model requests.");
	const body = parseJsonObject(await request.text());
	const other = requestedModels(request, target, body).find(
		(model) => model !== connection.model,
	);
	if (other !== undefined)
		return chatError(
			403,
			`HoBo stopped a request for ${isJsonString(other) ? other : "an unnamed model"}. ${providerNames[connection.tag]} is set up for ${connection.model}.`,
		);
	return passBack(
		await send(url, {
			method: "POST",
			headers: request.headers,
			body: JSON.stringify(body),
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
