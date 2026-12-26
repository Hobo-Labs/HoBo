import type {
	HttpTransport,
	TransportRequest,
	TransportResponse,
} from "@hobo/core";
import { isJsonObject, type JsonObject, type JsonValue } from "@hobo/core/json";
import { heldToPact } from "@hobo/testing-conformance/cloud";

export const FUNCTIONS_NAMESPACE_ID = "cccccccc-dddd-eeee-ffff-000000000000";
const NAMESPACES_PATH = "/v2/functions/namespaces/";
export const functionKey = (name: string, id = FUNCTIONS_NAMESPACE_ID) =>
	`fn-${id}/${name}`;
const FUNCTIONS_HOST = "faas-nyc1-2ef2e6cc.doserverless.co";
const API_HOST = "api.digitalocean.com";

const COLLECTIONS = [
	["/v2/databases", "databases", "database", 201],
	["/v2/droplets", "droplets", "droplet", 202],
	["/v2/vpcs", "vpcs", "vpc", 201],
	["/v2/firewalls", "firewalls", "firewall", 202],
	["/v2/load_balancers", "load_balancers", "load_balancer", 202],
	["/v2/volumes", "volumes", "volume", 201],
	["/v2/kubernetes/clusters", "kubernetes_clusters", "kubernetes_cluster", 201],
	["/v2/apps", "apps", "app", 200],
] as const;

export type FakeCollection = (typeof COLLECTIONS)[number][1];

export interface FakeDigitalOcean {
	readonly transport: HttpTransport;
	readonly records: ReadonlyMap<FakeCollection, Map<string, JsonObject>>;
	readonly functions: Map<string, JsonObject>;
	readonly buckets: Set<string>;
	readonly inventory: () => string;
}

function answer(status: number, body?: JsonValue): TransportResponse {
	return {
		status,
		headers: { "content-type": "application/json" },
		body: body === undefined ? "" : JSON.stringify(body),
	};
}

function bodyOf(request: TransportRequest): JsonObject {
	const parsed: JsonValue = JSON.parse(request.body ?? "{}");
	if (!isJsonObject(parsed)) throw new Error("expected a JSON object body");
	return parsed;
}

export function fakeFunction(
	namespace: string,
	name: string,
	body: JsonObject,
): JsonObject {
	return {
		version: "0.0.1",
		publish: false,
		updated: 1,
		limits: { timeout: 3000, memory: 256 },
		parameters: [],
		...body,
		namespace,
		name,
	};
}

export function fakeDigitalOcean(): FakeDigitalOcean {
	const records = new Map(
		COLLECTIONS.map(([, listKey]) => [listKey, new Map<string, JsonObject>()]),
	);
	const functions = new Map<string, JsonObject>();
	const buckets = new Set<string>();
	let allocated = 100;

	function controlPlane(request: TransportRequest, url: URL) {
		if (
			request.method === "GET" &&
			url.pathname === "/v2/tags/hobo-server%3Aapi"
		)
			return answer(200, {
				tag: {
					name: "hobo-server:api",
					resources: { count: 0, droplets: { count: 0 } },
				},
			});
		if (url.pathname.startsWith(NAMESPACES_PATH)) {
			const uuid = url.pathname.slice(NAMESPACES_PATH.length);
			return answer(200, {
				namespace: {
					api_host: `https://${FUNCTIONS_HOST}`,
					namespace: `fn-${uuid}`,
					uuid,
					key: "fake-namespace-key",
				},
			});
		}
		const collection = COLLECTIONS.find(
			([path]) => url.pathname === path || url.pathname.startsWith(`${path}/`),
		);
		if (collection === undefined) return answer(404);
		const [path, listKey, itemKey, createdStatus] = collection;
		const items = records.get(listKey);
		if (items === undefined) return answer(404);
		const [, id, subresource] = url.pathname.slice(path.length).split("/");
		if (id === undefined) {
			if (request.method === "GET")
				return answer(200, {
					[listKey]: [...items.values()],
					links: {},
					meta: { total: items.size },
				});
			allocated += 1;
			const created = { id: String(allocated), ...bodyOf(request) };
			items.set(created.id, created);
			return answer(createdStatus, {
				[itemKey]: created,
				...(listKey === "droplets" && { links: {} }),
			});
		}
		const existing = items.get(id);
		if (existing === undefined) return answer(404);
		if (request.method === "GET") return answer(200, { [itemKey]: existing });
		if (request.method === "DELETE") {
			items.delete(id);
			return listKey === "apps" ? answer(200, { id }) : answer(204);
		}
		if (request.method !== "PUT" || subresource !== undefined)
			return answer(405);
		const replaced = { id, ...bodyOf(request) };
		items.set(id, replaced);
		return answer(200, { [itemKey]: replaced });
	}

	function namespaceHost(request: TransportRequest, url: URL) {
		const [, , , , namespace, , action] = url.pathname.split("/");
		const name = `${namespace}/${action}`;
		const existing = functions.get(name);
		if (request.method === "PUT") {
			if (
				existing !== undefined &&
				url.searchParams.get("overwrite") !== "true"
			)
				return answer(409, { error: "resource already exists" });
			const written = fakeFunction(
				namespace ?? "",
				action ?? "",
				bodyOf(request),
			);
			functions.set(name, written);
			return answer(200, written);
		}
		if (existing === undefined) return answer(404);
		if (request.method === "DELETE") functions.delete(name);
		return answer(200, existing);
	}

	function spaces(request: TransportRequest, url: URL) {
		const [region] = url.host.split(".");
		const name = `${region}${url.pathname}`;
		if (request.method === "PUT") {
			if (buckets.has(name)) return answer(409);
			buckets.add(name);
			return answer(200);
		}
		if (!buckets.has(name)) return answer(404);
		if (request.method === "DELETE") {
			buckets.delete(name);
			return answer(204);
		}
		return answer(200);
	}

	return {
		records,
		functions,
		buckets,
		inventory: () =>
			JSON.stringify([
				[...records].map(([kind, items]) => [
					kind,
					[...items.values()].map(({ id: _allocated, ...record }) => record),
				]),
				[...functions],
				[...buckets],
			]),
		transport: heldToPact(
			new URL("../../contracts/", import.meta.url),
			async (request) => {
				const url = new URL(request.url);
				if (url.host === API_HOST) return controlPlane(request, url);
				if (url.host === FUNCTIONS_HOST) return namespaceHost(request, url);
				return spaces(request, url);
			},
		),
	};
}
