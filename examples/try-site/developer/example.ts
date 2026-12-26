import { isJsonObject, type JsonObject, type JsonValue } from "@hobo/core/json";
import type { SelectionCandidate } from "@hobo/manifest-profiles";
import type { ContainerSpec } from "./container.js";

export type OpenStore<Store> = {
	readonly store: Store;
	readonly software: string;
	readonly close: () => Promise<void>;
};

export type ApiRequest = {
	readonly method: "GET" | "POST";
	readonly path: string;
	readonly body?: JsonObject;
};

export type Handler = (request: Request) => Promise<Response>;

export type DeveloperExample<Store> = {
	readonly id: string;
	readonly title: string;
	readonly port: number;
	readonly storePort: number;
	readonly recipe: string;
	readonly stores: {
		readonly standard: string;
		readonly others: Readonly<Record<string, SelectionCandidate>>;
	};
	readonly container: ContainerSpec;
	readonly openOffline: () => Promise<OpenStore<Store>>;
	readonly connect: (url: string) => Promise<OpenStore<Store>>;
	readonly api: (store: Store) => Handler;
	readonly walkthrough: readonly ApiRequest[];
	readonly refused: ApiRequest;
	readonly kept: ApiRequest;
};

export const reply = (status: number, body: JsonValue) =>
	Response.json(body, { status });

export async function readJsonObject(
	request: Request,
): Promise<JsonObject | undefined> {
	const body: JsonValue = await request.json().catch(() => null);
	return isJsonObject(body) ? body : undefined;
}

export function jsonApi<Store>(
	store: Store,
	route: (request: Request, path: string) => Promise<Response> | undefined,
	ping: (store: Store) => Promise<void>,
): Handler {
	return async (request) => {
		const { pathname } = new URL(request.url);
		if (
			request.method === "POST" &&
			request.headers.get("content-type")?.split(";")[0] !== "application/json"
		)
			return reply(415, { error: "Send JSON." });
		try {
			if (request.method === "GET" && pathname === "/health") {
				await ping(store);
				return reply(200, { status: "ready" });
			}
			return (
				(await route(request, pathname)) ??
				reply(404, { error: "Nothing is here." })
			);
		} catch {
			return reply(503, { error: "store-unavailable" });
		}
	};
}

export async function ask(
	handler: Handler,
	{ method, path, body }: ApiRequest,
	origin = "http://example.test",
) {
	const response = await handler(
		new Request(new URL(path, origin), {
			method,
			...(body && {
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
		}),
	);
	return {
		request: [method, path, body && JSON.stringify(body)]
			.filter(Boolean)
			.join(" "),
		result: `${response.status} ${await response.text()}`,
	};
}

export async function askInOrder(
	handler: Handler,
	requests: readonly ApiRequest[],
	origin?: string,
) {
	const answers = [];
	for (const request of requests)
		answers.push(await ask(handler, request, origin));
	return answers;
}

export async function runOffline<Store>(example: DeveloperExample<Store>) {
	const { store, software, close } = await example.openOffline();
	try {
		return {
			software,
			answers: await askInOrder(example.api(store), example.walkthrough),
		};
	} finally {
		await close();
	}
}
