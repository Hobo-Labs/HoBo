import type { HttpTransport, TransportResponse } from "@hobo/core";
import {
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import { isJsonArray, isJsonObject } from "@hobo/core/json-value";
import { heldToPact } from "@hobo/testing-conformance/cloud";

export interface FakeHostinger {
	readonly transport: HttpTransport;
	readonly machines: Map<string, JsonObject>;
	readonly zones: Map<string, JsonValue>;
	readonly websites: Map<string, JsonObject>;
	readonly databases: Map<string, JsonObject>;
	readonly inventory: () => string;
}

function answer(status: number, body: JsonValue): TransportResponse {
	return { status, headers: {}, body: JSON.stringify(body) };
}

const ACCEPTED = answer(200, { message: "Request accepted" });
const ABSENT = answer(404, { message: "Not found" });

export function fakeMachine(
	id: number,
	hostname: string,
	state: string,
): JsonObject {
	return {
		id,
		hostname,
		state,
		actions_lock: "unlocked",
		plan: "KVM 2",
		data_center_id: 4,
		template: { id: 1002, name: "ubuntu-24-04" },
		ipv4: [{ id: 52, address: "203.0.113.9", ptr: null }],
		created_at: "2026-08-19T12:00:00Z",
	};
}

export function fakeHostinger(): FakeHostinger {
	const machines = new Map<string, JsonObject>();
	const zones = new Map<string, JsonValue>();
	const websites = new Map<string, JsonObject>();
	const databases = new Map<string, JsonObject>();

	function machineAnswer(
		method: string,
		id: string | undefined,
		action: string | undefined,
		body: JsonObject,
	): TransportResponse | undefined {
		if (id === undefined)
			return method === "GET" ? answer(200, [...machines.values()]) : undefined;
		const machine = machines.get(id);
		if (machine === undefined) return ABSENT;
		if (method === "GET") return answer(200, machine);
		const { hostname } = body;
		if (hostname === undefined) return undefined;
		if (method === "PUT" && action === "hostname") {
			machines.set(id, { ...machine, hostname });
			return ACCEPTED;
		}
		if (method === "POST" && action === "setup") {
			const created = { ...machine, hostname, state: "creating" };
			machines.set(id, created);
			return answer(200, created);
		}
		return undefined;
	}

	function zoneAnswer(
		method: string,
		domain: string,
		body: JsonObject,
	): TransportResponse | undefined {
		const zone = zones.get(domain);
		if (zone === undefined) return ABSENT;
		if (method === "GET") return answer(200, zone);
		const key = (set: JsonValue) =>
			isJsonObject(set) ? `${set.name} ${set.type}` : "";
		const without = (sets: readonly JsonValue[]) => {
			const gone = new Set(sets.map(key));
			return isJsonArray(zone) ? zone.filter((set) => !gone.has(key(set))) : [];
		};
		if (method === "PUT" && isJsonArray(body.zone)) {
			zones.set(domain, [...without(body.zone), ...body.zone]);
			return ACCEPTED;
		}
		if (method !== "DELETE" || !isJsonArray(body.filters)) return undefined;
		zones.set(domain, without(body.filters));
		return ACCEPTED;
	}

	function namedAnswer(
		held: Map<string, JsonObject>,
		method: string,
		name: string | undefined,
		created: JsonObject,
		scope = "",
	): TransportResponse | undefined {
		if (method === "GET")
			return answer(200, {
				data: [...held].flatMap(([key, item]) =>
					key.startsWith(scope) ? [item] : [],
				),
				meta: { current_page: 1, per_page: 100, total: held.size },
			});
		if (method === "DELETE" && name !== undefined)
			return held.delete(`${scope}${name}`) ? ACCEPTED : ABSENT;
		const key = `${scope}${String(created.name ?? created.domain)}`;
		if (method !== "POST" || held.has(key)) return undefined;
		held.set(key, created);
		return ACCEPTED;
	}

	return {
		machines,
		zones,
		websites,
		databases,
		inventory: () =>
			JSON.stringify([
				[...machines],
				[...zones],
				[...websites],
				[...databases],
			]),
		transport: heldToPact(
			new URL("../../contracts/", import.meta.url),
			async ({ method, url, body: sent }) => {
				const { pathname } = new URL(url);
				const body = sent === undefined ? {} : parseJsonObject(sent);
				const [, , family, , collection, ...rest] = pathname
					.split("/")
					.map(decodeURIComponent);
				const answered =
					family === "vps"
						? machineAnswer(method, rest[0], rest[1], body)
						: family === "dns"
							? zoneAnswer(method, rest[0] ?? "", body)
							: collection === "websites"
								? namedAnswer(websites, method, rest[0], {
										...body,
										is_enabled: true,
									})
								: namedAnswer(
										databases,
										method,
										rest[2],
										{
											name: String(body.name ?? "").replace(
												new RegExp(`^(?!${rest[0]}_)`, "u"),
												`${rest[0]}_`,
											),
											user: body.user ?? "",
											domain: body.website_domain ?? "",
											host: "mysql.hostinger.com",
										},
										`${rest[0]}/`,
									);
				return (
					answered ??
					answer(422, { message: `unexpected ${method} ${pathname}` })
				);
			},
		),
	};
}
