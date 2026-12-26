import type { HttpTransport, TransportResponse } from "@hobo/core";
import {
	isJsonArray,
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import { heldToPact } from "@hobo/testing-conformance/cloud";
import { WORKER_MULTIPART_BOUNDARY } from "../../src/resolvers.js";

export const FAKE_ACCOUNT = "acct-1234";

export interface FakeWorker {
	readonly script: string;
	readonly mainModule: string;
	readonly tags: readonly string[];
	readonly workersDev: boolean;
}

export interface FakeAccount {
	readonly buckets: Map<string, JsonObject>;
	readonly databases: Map<string, JsonObject>;
	readonly namespaces: Map<string, JsonObject>;
	readonly queues: Map<string, JsonObject>;
	readonly projects: Map<string, JsonObject>;
	readonly workers: Map<string, FakeWorker>;
	readonly schedules: Map<string, readonly string[]>;
}

export function emptyAccount(): FakeAccount {
	return {
		buckets: new Map(),
		databases: new Map(),
		namespaces: new Map(),
		queues: new Map(),
		projects: new Map(),
		workers: new Map(),
		schedules: new Map(),
	};
}

export function inventoryOf(account: FakeAccount): string {
	return JSON.stringify(
		Object.entries(account).map(([kind, items]) => [
			kind,
			[...items.entries()],
		]),
	);
}

interface FakeCall {
	readonly method: string;
	readonly id: string | undefined;
	readonly search: URLSearchParams;
	readonly body: string;
}

function envelope(status: number, body: JsonObject): TransportResponse {
	return {
		status,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ messages: [], ...body }),
	};
}

function ok(result: JsonValue): TransportResponse {
	return envelope(200, { success: true, errors: [], result });
}

function listed(items: readonly JsonObject[]): TransportResponse {
	return envelope(200, {
		success: true,
		errors: [],
		result: [...items],
		result_info: {
			page: 1,
			per_page: 100,
			count: items.length,
			total_count: items.length,
		},
	});
}

function refused(status: number, message: string): TransportResponse {
	return envelope(status, {
		success: false,
		errors: [{ code: status, message }],
		result: null,
	});
}

interface Collection {
	readonly items: Map<string, JsonObject>;
	readonly create: (body: JsonObject) => readonly [string, JsonObject];
	readonly nameKey: string;
}

function collections(account: FakeAccount): ReadonlyMap<string, Collection> {
	let minted = 0;
	const mint = (prefix: string) => {
		minted += 1;
		return `${prefix}-hobo-${minted}`;
	};
	return new Map<string, Collection>([
		[
			"r2/buckets",
			{
				items: account.buckets,
				nameKey: "name",
				create: (body) => [String(body.name), { ...body, location: "WNAM" }],
			},
		],
		[
			"d1/database",
			{
				items: account.databases,
				nameKey: "name",
				create: (body) => {
					const uuid = mint("d1");
					return [uuid, { ...body, uuid }];
				},
			},
		],
		[
			"storage/kv/namespaces",
			{
				items: account.namespaces,
				nameKey: "title",
				create: (body) => {
					const id = mint("kv");
					return [id, { ...body, id }];
				},
			},
		],
		[
			"queues",
			{
				items: account.queues,
				nameKey: "queue_name",
				create: (body) => {
					const id = mint("queue");
					return [id, { ...body, queue_id: id }];
				},
			},
		],
		[
			"pages/projects",
			{
				items: account.projects,
				nameKey: "name",
				create: (body) => [String(body.name), body],
			},
		],
	]);
}

function answerCollection(
	{ items, create, nameKey }: Collection,
	call: FakeCall,
): TransportResponse {
	if (call.id === undefined) {
		if (call.method === "GET") {
			const name = call.search.get("name");
			return listed(
				[...items.values()].filter(
					(item) => name === null || item[nameKey] === name,
				),
			);
		}
		const body = parseJsonObject(call.body);
		const [id, item] = create(body);
		if ([...items.values()].some((other) => sameName(other, item, nameKey)))
			return refused(409, "the name is taken");
		items.set(id, item);
		return ok(item);
	}
	const found = items.get(call.id);
	if (found === undefined) return refused(404, "not found");
	if (call.method === "GET") return ok(found);
	if (call.method === "DELETE") {
		items.delete(call.id);
		return ok(null);
	}
	const updated = Object.fromEntries([
		...Object.entries(found),
		...Object.entries(parseJsonObject(call.body)),
	]);
	items.set(call.id, updated);
	return ok(updated);
}

function sameName(
	one: JsonObject,
	other: JsonObject,
	nameKey: string,
): boolean {
	return (
		Object.hasOwn(one, nameKey) &&
		Object.hasOwn(other, nameKey) &&
		one[nameKey] === other[nameKey]
	);
}

function uploadedWorker(
	body: string,
	previous: FakeWorker | undefined,
): FakeWorker {
	const [, metadataPart = "", modulePart = ""] = body.split(
		`--${WORKER_MULTIPART_BOUNDARY}`,
	);
	const content = (part: string) =>
		part.slice(part.indexOf("\r\n\r\n") + 4, -2);
	const metadata = parseJsonObject(content(metadataPart));
	return {
		script: content(modulePart),
		mainModule: String(metadata.main_module),
		tags: isJsonArray(metadata.tags) ? metadata.tags.map(String) : [],
		workersDev: previous?.workersDev ?? false,
	};
}

function answerWorker(
	account: FakeAccount,
	name: string,
	facet: string | undefined,
	call: FakeCall,
): TransportResponse {
	if (facet === "schedules") {
		const crons = account.schedules.get(name);
		return crons === undefined
			? refused(404, "no such Worker")
			: ok({ schedules: crons.map((cron) => ({ cron })) });
	}
	const worker = account.workers.get(name);
	if (facet === undefined && call.method === "PUT") {
		account.workers.set(name, uploadedWorker(call.body, worker));
		return ok({ id: name });
	}
	if (worker === undefined) return refused(404, "no such Worker");
	if (facet === "settings")
		return ok({
			bindings: [],
			compatibility_flags: [],
			tags: [...worker.tags],
		});
	if (facet === "subdomain") {
		if (call.method === "GET") return ok({ enabled: worker.workersDev });
		const workersDev = parseJsonObject(call.body).enabled === true;
		account.workers.set(name, { ...worker, workersDev });
		return ok({ enabled: workersDev });
	}
	if (call.method === "DELETE") {
		account.workers.delete(name);
		return ok(null);
	}
	return {
		status: 200,
		headers: { "content-type": "multipart/form-data; boundary=fake" },
		body: [
			"--fake",
			`Content-Disposition: form-data; name="${worker.mainModule}"; filename="${worker.mainModule}"`,
			"Content-Type: application/javascript+module",
			"",
			worker.script,
			"--fake--",
			"",
		].join("\r\n"),
	};
}

export function createFakeCloudflare(account: FakeAccount): HttpTransport {
	const products = collections(account);
	return heldToPact(
		new URL("../../contracts/", import.meta.url),
		async (request) => {
			const url = new URL(request.url);
			const path = url.pathname
				.replace(`/client/v4/accounts/${FAKE_ACCOUNT}/`, "")
				.split("/")
				.map(decodeURIComponent);
			const call = {
				method: request.method,
				search: url.searchParams,
				body: request.body ?? "",
			};
			if (path[0] === "workers") {
				const [, kind, name = "", facet] = path;
				return kind === "subdomain"
					? ok({ subdomain: "account-owned" })
					: answerWorker(account, name, facet, { ...call, id: name });
			}
			for (const [prefix, collection] of products) {
				const depth = prefix.split("/").length;
				if (path.slice(0, depth).join("/") === prefix)
					return answerCollection(collection, { ...call, id: path[depth] });
			}
			return refused(404, `no fake for ${url.pathname}`);
		},
	);
}
