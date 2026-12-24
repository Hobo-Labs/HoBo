import type { HttpTransport, JsonObject, TransportRequest } from "@hobo/core";
import { checkPagerDutyConfig } from "../src/index.js";

export const SERVICE = "PSERVICE1";
export const POLICY_ID = "PPOLICY01";
export const ADA = "PADA0001";
export const GRACE = "PGRACE01";

const checked = checkPagerDutyConfig({
	region: "us",
	serviceId: SERVICE,
	credentialRef: "owner://PAGERDUTY_TEST",
	fromRef: "owner://PAGERDUTY_FROM_TEST",
});
if (!checked.ok) throw new Error("the test configuration is invalid");
export const CONFIG = checked.value;

export const credentials = {
	async resolve(ref: string) {
		return {
			token: ref === CONFIG.fromRef ? "responder@example.com" : "synthetic-key",
		};
	},
};

type StoredIncident = {
	id: string;
	key: string;
	status: "triggered" | "acknowledged" | "resolved";
	assignee: string;
	changedBy: { id: string; type: string };
	log: JsonObject[];
};

type Answer = Readonly<{ status: number; body: JsonObject }>;

export function fakePagerDuty(now: () => number) {
	const requests: TransportRequest[] = [];
	const incidents: StoredIncident[] = [];
	const world = {
		requests,
		incidents,
		onCall: [
			{ user: ADA, level: 1 },
			{ user: GRACE, level: 2 },
		],
		fault: undefined as
			| ((request: TransportRequest) => number | "lost" | undefined)
			| undefined,
		paged: () =>
			incidents.flatMap((incident) =>
				incident.log
					.filter((entry) => entry.type === "notify_log_entry")
					.map((entry) => entry.user),
			),
		answer(
			id: string,
			status: "acknowledged" | "resolved",
			agent: { id: string; type: string },
		) {
			const incident = byId(id);
			incident.status = status;
			incident.changedBy = agent;
			record(
				incident,
				status === "acknowledged"
					? "acknowledge_log_entry"
					: "resolve_log_entry",
				{ agent },
			);
		},
	};
	let entries = 0;

	function byId(id: string): StoredIncident {
		const incident = incidents.find((item) => item.id === id);
		if (!incident) throw new Error(`no incident ${id}`);
		return incident;
	}
	function record(incident: StoredIncident, type: string, extra: JsonObject) {
		entries += 1;
		incident.log.unshift({
			id: `RLOG${entries}`,
			type,
			created_at: `${new Date(now()).toISOString().slice(0, 19)}Z`,
			...extra,
		});
	}
	function notify(incident: StoredIncident) {
		record(incident, "notify_log_entry", {
			agent: { id: SERVICE, type: "service_reference" },
			user: { id: incident.assignee, type: "user_reference" },
		});
	}
	function view(incident: StoredIncident): JsonObject {
		return {
			id: incident.id,
			type: "incident",
			status: incident.status,
			incident_key: incident.key,
			last_status_change_by: incident.changedBy,
			assignments:
				incident.status === "resolved"
					? []
					: [{ assignee: { id: incident.assignee, type: "user_reference" } }],
		};
	}
	function route(request: TransportRequest): Answer {
		const url = new URL(request.url);
		const sent = request.body ? JSON.parse(request.body) : undefined;
		const [, collection, id, child] = url.pathname.split("/");
		const page = (key: string, items: JsonObject[]) => {
			const offset = Number(url.searchParams.get("offset") ?? 0);
			const limit = Number(url.searchParams.get("limit") ?? 25);
			return {
				status: 200,
				body: {
					[key]: items.slice(offset, offset + limit),
					limit,
					offset,
					more: offset + limit < items.length,
					total: null,
				},
			};
		};
		if (collection === "oncalls")
			return page(
				"oncalls",
				world.onCall.map(({ user, level }) => ({
					user: { id: user, type: "user_reference" },
					escalation_level: level,
					start: `${new Date(now()).toISOString().slice(0, 19)}Z`,
					end: `${new Date(now() + 86_400_000).toISOString().slice(0, 19)}Z`,
				})),
			);
		if (request.method === "POST") {
			const input = sent.incident;
			if (
				incidents.some(
					(item) =>
						item.key === input.incident_key && item.status !== "resolved",
				)
			)
				return { status: 400, body: { error: { message: "duplicate" } } };
			const incident: StoredIncident = {
				id: `PINC${incidents.length + 1}`,
				key: input.incident_key,
				status: "triggered",
				assignee: input.assignments[0].assignee.id,
				changedBy: { id: SERVICE, type: "service_reference" },
				log: [],
			};
			incidents.push(incident);
			notify(incident);
			return { status: 201, body: { incident: view(incident) } };
		}
		if (id === undefined)
			return page(
				"incidents",
				incidents
					.filter((item) => item.key === url.searchParams.get("incident_key"))
					.map(view),
			);
		const incident = byId(id);
		if (child === "log_entries") return page("log_entries", incident.log);
		if (request.method === "PUT") {
			incident.assignee = sent.incident.assignments[0].assignee.id;
			if (sent.incident.status) incident.status = sent.incident.status;
			notify(incident);
		}
		return { status: 200, body: { incident: view(incident) } };
	}
	const http: HttpTransport = async (request) => {
		requests.push(request);
		const fault = world.fault?.(request);
		if (fault !== undefined && fault !== "lost")
			return {
				status: fault,
				headers: {},
				body: '{"error":{"message":"refused","code":2001}}',
			};
		const { status, body } = route(request);
		if (fault === "lost") throw new Error("connection reset synthetic-key");
		return { status, headers: {}, body: JSON.stringify(body) };
	};
	return Object.assign(world, { http });
}
