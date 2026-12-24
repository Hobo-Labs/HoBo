import type {
	DeliveryReceipt,
	HumanDecision,
	PageReceiver,
	PageRequest,
} from "@hobo/cd-core/escalation";
import { field, list, text } from "@hobo/cd-core/sources";
import type { JsonObject, JsonValue } from "@hobo/core";
import {
	createPagerDutyClient,
	type PagerDutyClient,
	type PagerDutyClientDeps,
} from "./client.js";
import { PagerDutyError } from "./errors.js";

type Incident = Readonly<{
	id: string;
	status: string;
	assignees: readonly string[];
	answered: boolean;
}>;

const DECISIONS: ReadonlyMap<string, HumanDecision["decision"]> = new Map([
	["acknowledge_log_entry", "acknowledged"],
	["acknowledgement_log_entry", "acknowledged"],
	["resolve_log_entry", "resolved"],
]);

function isPerson(agent: JsonValue | undefined): boolean {
	const type = text(agent, "type");
	return type === "user_reference" || type === "user";
}

function incidentOf(value: JsonValue | undefined): Incident {
	const id = text(value, "id");
	const status = text(value, "status");
	if (id === undefined || status === undefined)
		throw new PagerDutyError(
			"pagerduty-response-invalid",
			"an incident has no id or status",
		);
	return {
		id,
		status,
		answered:
			status !== "triggered" && isPerson(field(value, "last_status_change_by")),
		assignees: list(value, "assignments").flatMap(
			(assignment) => text(field(assignment, "assignee"), "id") ?? [],
		),
	};
}

function assignTo(responderId: string): JsonObject {
	return {
		assignments: [{ assignee: { id: responderId, type: "user_reference" } }],
	};
}

async function readIncident(
	client: PagerDutyClient,
	id: string,
): Promise<Incident | undefined> {
	const { status, body } = await client.send({
		method: "GET",
		path: `/incidents/${encodeURIComponent(id)}`,
		accept: [404],
	});
	return status === 404 ? undefined : incidentOf(field(body, "incident"));
}

async function findIncident(
	client: PagerDutyClient,
	serviceId: string,
	incidentKey: string,
): Promise<Incident | undefined> {
	const found = (
		await client.all("/incidents", "incidents", [
			["incident_key", incidentKey],
			["service_ids[]", serviceId],
			["date_range", "all"],
		])
	).map(incidentOf);
	return (
		found.find((incident) => incident.status !== "resolved") ?? found.at(-1)
	);
}

type EntryFacts = Readonly<{ id: string; type: string; atMs: number }>;

function entryFacts(entry: JsonValue): EntryFacts {
	const id = text(entry, "id");
	const type = text(entry, "type");
	const atMs = Date.parse(text(entry, "created_at") ?? "");
	if (id === undefined || type === undefined || Number.isNaN(atMs))
		throw new PagerDutyError(
			"pagerduty-response-invalid",
			"a log entry has no id, type or time",
		);
	return { id, type, atMs };
}

function receiptOf(entry: JsonValue): DeliveryReceipt | undefined {
	const { id, type, atMs } = entryFacts(entry);
	const responderId = text(field(entry, "user"), "id");
	return type === "notify_log_entry" && responderId !== undefined
		? { receiptId: id, responderId, deliveredAtMs: atMs }
		: undefined;
}

function decisionOf(entry: JsonValue): HumanDecision | undefined {
	const { id, type, atMs } = entryFacts(entry);
	const decision = DECISIONS.get(type);
	const agent = field(entry, "agent");
	const responderId = text(agent, "id");
	return decision !== undefined && isPerson(agent) && responderId !== undefined
		? { evidenceId: id, responderId, decision, answeredAtMs: atMs }
		: undefined;
}

export function createPagerDutyReceiver(d: PagerDutyClientDeps): PageReceiver {
	const client = createPagerDutyClient(d);
	const { serviceId } = d.config;

	async function create(
		input: PageRequest,
		incidentKey: string,
	): Promise<string | undefined> {
		const { status, body } = await client.send({
			method: "POST",
			path: "/incidents",
			accept: [400],
			body: {
				incident: {
					type: "incident",
					title: input.title,
					service: { id: serviceId, type: "service_reference" },
					urgency: "high",
					incident_key: incidentKey,
					...(input.details === undefined
						? undefined
						: { body: { type: "incident_body", details: input.details } }),
					...assignTo(input.responderId),
				},
			},
		});
		return status === 400 ? undefined : incidentOf(field(body, "incident")).id;
	}

	return Object.freeze({
		async page(input) {
			const { pageRef, responderId } = input;
			const repeated =
				pageRef !== undefined && input.previousResponderId === responderId;
			const key = repeated ? input.idempotencyKey : input.escalationId;
			const find = () => findIncident(client, serviceId, key);
			let incident =
				pageRef === undefined || repeated
					? await find()
					: await readIncident(client, pageRef);
			if (!incident) {
				const created = await create(input, key);
				if (created) return { status: "accepted", pageRef: created };
				incident = await find();
			}
			if (!incident) return { status: "rejected", code: "request-refused" };
			const paged =
				incident.answered ||
				(incident.status === "triggered" &&
					incident.assignees.includes(responderId));
			if (paged) return { status: "accepted", pageRef: incident.id };
			const { status } = await client.send({
				method: "PUT",
				path: `/incidents/${encodeURIComponent(incident.id)}`,
				accept: [400],
				body: {
					incident: {
						type: "incident_reference",
						...(incident.status === "triggered"
							? undefined
							: { status: "triggered" }),
						...assignTo(responderId),
					},
				},
			});
			return status === 400
				? { status: "rejected", code: "request-refused" }
				: { status: "accepted", pageRef: incident.id };
		},
		async observe({ pageRef }) {
			const entries = await client
				.all(
					`/incidents/${encodeURIComponent(pageRef)}/log_entries`,
					"log_entries",
				)
				.catch((error) => {
					if (error instanceof PagerDutyError && error.status === 404)
						return [];
					throw error;
				});
			const decision = entries
				.flatMap((entry) => decisionOf(entry) ?? [])
				.sort((a, b) => a.answeredAtMs - b.answeredAtMs)[0];
			return {
				deliveries: entries.flatMap((entry) => receiptOf(entry) ?? []),
				...(decision ? { decision } : undefined),
			};
		},
	} satisfies PageReceiver);
}
