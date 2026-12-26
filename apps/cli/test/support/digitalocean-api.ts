import type { HttpTransport } from "@hobo-labs/core";
import {
	isJsonObject,
	type JsonObject,
	parseJsonObject,
} from "../../src/json.js";

type Fault = "lost-request" | "lost-response" | { readonly status: number };

export const ACCOUNT_TOKEN = "stand-in-token";
export const TEST_SIZE = {
	slug: "test-4cpu-16gb",
	vcpus: 4,
	memory: 16_384,
	disk: 100,
	price_hourly: 0.2,
	price_monthly: 134.4,
	regions: ["test1"],
	available: true,
};

const COLLECTIONS = {
	droplets: "droplet",
	vpcs: "vpc",
	firewalls: "firewall",
} as const;
interface ApiAnswer {
	readonly status: number;
	readonly body?: JsonObject;
}
interface WireAnswer {
	readonly status: number;
	readonly body: string;
}
type Collection = keyof typeof COLLECTIONS;
const isCollection = (name: string): name is Collection =>
	Object.hasOwn(COLLECTIONS, name);

export class LostConnection extends Error {}

export function createDigitalOceanApi(size: JsonObject = TEST_SIZE) {
	const records = {
		droplets: new Map<string, JsonObject>(),
		vpcs: new Map<string, JsonObject>(),
		firewalls: new Map<string, JsonObject>(),
	};
	const tags = new Set<string>();
	const requests: { method: string; path: string; body?: JsonObject }[] = [];
	const faults: { method: string; path: string; fault: Fault }[] = [];
	const settings = {
		size,
		defaultNetwork: false,
		team: "team-1",
		status: "active",
	};
	let nextId = 1000;

	function created(kind: Collection, body: JsonObject): JsonObject {
		nextId += 1;
		if (kind === "droplets")
			return {
				id: nextId,
				name: body.name ?? null,
				status: "active",
				size_slug: body.size ?? null,
				vcpus: settings.size.vcpus ?? null,
				memory: settings.size.memory ?? null,
				disk: settings.size.disk ?? null,
				region: { slug: body.region ?? null },
				image: { id: 1, slug: body.image ?? null },
				vpc_uuid: body.vpc_uuid ?? null,
				tags: body.tags ?? [],
				networks: { v4: [], v6: [] },
			};
		if (kind === "vpcs")
			return {
				id: `vpc-${nextId}`,
				name: body.name ?? null,
				region: body.region ?? null,
				ip_range: "10.10.0.0/20",
				default: settings.defaultNetwork,
			};
		return {
			id: `firewall-${nextId}`,
			name: body.name ?? null,
			status: "succeeded",
			inbound_rules: body.inbound_rules ?? [],
			outbound_rules: body.outbound_rules ?? [],
			tags: body.tags ?? [],
			pending_changes: [],
		};
	}

	function answer(
		method: string,
		path: string,
		body: JsonObject | undefined,
		tag: string | null,
	): ApiAnswer {
		const [, , name = "", id] = path.split("/").map(decodeURIComponent);
		if (name === "account")
			return {
				status: 200,
				body: {
					account: {
						uuid: "user-1",
						team: { uuid: settings.team },
						status: settings.status,
						droplet_limit: 10,
					},
				},
			};
		if (name === "sizes")
			return { status: 200, body: { sizes: [settings.size] } };
		if (name === "tags") {
			const tag = id ?? String(body?.name);
			if (method === "POST") tags.add(tag);
			return tags.has(tag)
				? { status: 200, body: { tag: { name: tag } } }
				: { status: 404, body: { id: "not_found" } };
		}
		if (!isCollection(name)) return { status: 404, body: { id: "not_found" } };
		const held = records[name];
		const itemKey = COLLECTIONS[name];
		if (method === "POST") {
			const record = created(name, body ?? {});
			held.set(String(record.id), record);
			return { status: 202, body: { [itemKey]: record } };
		}
		if (id === undefined)
			return {
				status: 200,
				body: {
					[name]: [...held.values()].filter(
						({ tags }) =>
							tag === null || (Array.isArray(tags) && tags.includes(tag)),
					),
				},
			};
		const record = held.get(id);
		if (record === undefined) return { status: 404, body: { id: "not_found" } };
		if (method !== "DELETE")
			return { status: 200, body: { [itemKey]: record } };
		if (
			name === "vpcs" &&
			(record.default === true ||
				[...records.droplets.values()].some(({ vpc_uuid }) => vpc_uuid === id))
		)
			return { status: 403, body: { id: "forbidden" } };
		held.delete(id);
		return { status: 204 };
	}

	function handle(input: {
		readonly method: string;
		readonly path: string;
		readonly token: string | undefined;
		readonly body?: string | undefined;
	}): WireAnswer {
		const [path = "", query] = input.path.split("?");
		const parsed = input.body ? parseJsonObject(input.body) : undefined;
		requests.push({
			method: input.method,
			path,
			...(isJsonObject(parsed) ? { body: parsed } : undefined),
		});
		if (input.token !== `Bearer ${ACCOUNT_TOKEN}`)
			return { status: 401, body: '{"id":"unauthorized"}' };
		const at = faults.findIndex(
			(entry) => entry.method === input.method && path.startsWith(entry.path),
		);
		const fault = at < 0 ? undefined : faults.splice(at, 1)[0]?.fault;
		if (fault === "lost-request") throw new LostConnection("connection lost");
		if (fault !== undefined && fault !== "lost-response")
			return { status: fault.status, body: '{"id":"refused"}' };
		const result = answer(
			input.method,
			path,
			parsed,
			new URLSearchParams(query).get("tag_name"),
		);
		if (fault === "lost-response") throw new LostConnection("connection lost");
		return {
			status: result.status,
			body: result.body ? JSON.stringify(result.body) : "",
		};
	}

	const transport: HttpTransport = async ({ url, method, headers, body }) => {
		const { pathname, search } = new URL(url);
		const token = Object.entries(headers).find(
			([name]) => name.toLowerCase() === "authorization",
		)?.[1];
		return {
			...handle({ method, path: `${pathname}${search}`, token, body }),
			headers: { "content-type": "application/json" },
		};
	};
	return {
		handle,
		records,
		requests,
		settings,
		transport,
		fail: (method: string, path: string, fault: Fault) =>
			faults.push({ method, path, fault }),
		creates: (path = "/v2/droplets") =>
			requests.filter(
				(request) => request.method === "POST" && request.path === path,
			),
	};
}
