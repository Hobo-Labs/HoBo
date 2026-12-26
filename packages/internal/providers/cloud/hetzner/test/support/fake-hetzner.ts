import type {
	HttpTransport,
	TransportRequest,
	TransportResponse,
} from "@hobo/core";
import { isJsonObject, type JsonObject, type JsonValue } from "@hobo/core/json";
import { heldToPact } from "@hobo/testing-conformance/cloud";

const COLLECTIONS = [
	["servers", "server"],
	["load_balancers", "load_balancer"],
	["volumes", "volume"],
	["storage_boxes", "storage_box"],
] as const;

export type FakeCollection = (typeof COLLECTIONS)[number][0];

export interface FakeHetzner {
	readonly transport: HttpTransport;
	readonly records: ReadonlyMap<FakeCollection, Map<string, JsonObject>>;
	readonly buckets: Set<string>;
	readonly inventory: () => string;
}

const ALREADY_OWNED =
	"<Error><Code>BucketAlreadyOwnedByYou</Code><Message>exists</Message></Error>";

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

function recordFrom(id: number, body: JsonObject): JsonObject {
	const { password: _password, ...stored } = body;
	return { ...stored, id };
}

function changedBy(action: string, body: JsonObject): JsonObject {
	return action === "change_algorithm" ? { algorithm: body } : body;
}

const ACTION = { id: 1, status: "success" };
const CREATED = new Map<FakeCollection, JsonObject>([
	["servers", { action: ACTION, next_actions: [], root_password: null }],
	["load_balancers", { action: ACTION }],
	["volumes", { action: ACTION, next_actions: [] }],
	["storage_boxes", { action: ACTION }],
]);
const DELETED = new Map<FakeCollection, TransportResponse>([
	["servers", answer(200, { action: ACTION })],
	["storage_boxes", answer(201, { action: ACTION })],
]);

export function fakeHetzner(): FakeHetzner {
	const records = new Map(
		COLLECTIONS.map(([listKey]) => [listKey, new Map<string, JsonObject>()]),
	);
	const buckets = new Set<string>();
	let allocated = 100;

	function api(request: TransportRequest, url: URL) {
		const [, , listKey, id, , action] = url.pathname.split("/");
		const collection = COLLECTIONS.find(([key]) => key === listKey);
		const items = collection && records.get(collection[0]);
		if (collection === undefined || items === undefined) return answer(404);
		const [listed, itemKey] = collection;
		if (id === undefined) {
			const name =
				request.method === "GET"
					? url.searchParams.get("name")
					: bodyOf(request).name;
			const matches = [...items.values()].filter((item) => item.name === name);
			if (request.method === "GET")
				return answer(200, {
					[listed]: matches,
					meta: { pagination: { total_entries: matches.length } },
				});
			if (matches.length > 0)
				return answer(409, { error: { code: "uniqueness_error" } });
			allocated += 1;
			const created = recordFrom(allocated, bodyOf(request));
			items.set(String(allocated), created);
			return answer(201, {
				[itemKey]: created,
				...CREATED.get(listed),
			});
		}
		const existing = items.get(id);
		if (existing === undefined) return answer(404);
		if (request.method === "GET") return answer(200, { [itemKey]: existing });
		if (request.method === "DELETE") {
			items.delete(id);
			return DELETED.get(listed) ?? answer(204);
		}
		if (request.method !== "POST" || action === undefined) return answer(405);
		items.set(id, { ...existing, ...changedBy(action, bodyOf(request)) });
		return answer(201, { action: ACTION });
	}

	function objectStorage(
		request: TransportRequest,
		url: URL,
	): TransportResponse {
		const [location] = url.host.split(".");
		const name = `${location}${url.pathname}`;
		if (request.method === "PUT") {
			if (buckets.has(name))
				return { status: 409, headers: {}, body: ALREADY_OWNED };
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
		buckets,
		inventory: () =>
			JSON.stringify([
				[...records].map(([kind, items]) => [
					kind,
					[...items.values()].map(({ id: _allocated, ...record }) => record),
				]),
				[...buckets],
			]),
		transport: heldToPact(
			new URL("../../contracts/", import.meta.url),
			async (request) => {
				const url = new URL(request.url);
				return url.host.endsWith("your-objectstorage.com")
					? objectStorage(request, url)
					: api(request, url);
			},
		),
	};
}
