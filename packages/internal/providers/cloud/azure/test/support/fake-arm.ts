import type { HttpTransport, TransportResponse } from "@hobo/core";
import {
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import { isJsonObject } from "@hobo/core/json-value";

const THROUGHPUT_SUFFIX = "/throughputSettings/default";
const TABLE_PATH = /\/databaseAccounts\/[^/]+\/tables\/[^/]+$/u;

export interface FakeArm {
	readonly transport: HttpTransport;
	readonly resources: Map<string, JsonObject>;
	readonly inventory: () => string;
}

function answer(status: number, body?: JsonObject): TransportResponse {
	return {
		status,
		headers: {},
		body: body === undefined ? "" : JSON.stringify(body),
	};
}

function record(value: JsonValue | undefined): JsonObject {
	return isJsonObject(value) ? value : {};
}

function withoutTags(resource: JsonObject): JsonObject {
	return Object.fromEntries(
		Object.entries(resource).filter(([key]) => key !== "tags"),
	);
}

export function createFakeArm(
	parents: ReadonlyMap<string, JsonObject>,
): FakeArm {
	const resources = new Map<string, JsonObject>();

	function throughput(
		method: string,
		tablePath: string,
		body: JsonObject,
	): TransportResponse {
		const table = resources.get(tablePath);
		if (table === undefined) return answer(404);
		const properties = record(table.properties);
		if (method === "PUT") {
			const { resource } = record(body.properties);
			resources.set(tablePath, {
				...table,
				properties: { ...properties, options: record(resource) },
			});
			return answer(200, body);
		}
		return properties.options === undefined
			? answer(404)
			: answer(200, { properties: { resource: properties.options } });
	}

	function put(path: string, body: JsonObject): TransportResponse {
		const existed = resources.has(path);
		const sent = TABLE_PATH.test(path) ? withoutTags(body) : body;
		const stored = { ...sent, id: path };
		resources.set(path, stored);
		return answer(existed ? 200 : 201, stored);
	}

	return {
		resources,
		inventory: () =>
			JSON.stringify([...resources].sort(([a], [b]) => (a < b ? -1 : 1))),
		transport: async (request) => {
			const path = decodeURIComponent(new URL(request.url).pathname);
			const body =
				request.body === undefined ? {} : parseJsonObject(request.body);
			if (path.endsWith(THROUGHPUT_SUFFIX))
				return throughput(
					request.method,
					path.slice(0, -THROUGHPUT_SUFFIX.length),
					body,
				);
			if (request.method === "PUT") return put(path, body);
			const found = parents.get(path) ?? resources.get(path);
			if (found === undefined)
				return answer(request.method === "DELETE" ? 204 : 404);
			if (request.method === "DELETE") {
				resources.delete(path);
				return answer(200);
			}
			if (request.method === "PATCH") {
				const patched = {
					...found,
					properties: {
						...record(found.properties),
						...record(body.properties),
					},
				};
				resources.set(path, patched);
				return answer(200, patched);
			}
			return answer(200, found);
		},
	};
}
