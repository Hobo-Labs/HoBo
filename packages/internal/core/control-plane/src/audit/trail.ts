import type { EventEnvelope, EventStore } from "@hobo/core";
import { isJsonObject, isJsonString } from "@hobo/core/json";
import { compareCodeUnits } from "@hobo/core/order";
import type { ParsedAuditQuery } from "../_generated/cue/audit/parse.js";
import type { AuditEvent, AuditPage } from "../_generated/cue/audit/types.js";
import { capabilityRegistryStream } from "../capability-review/index.js";
import { foldErasedSubjects } from "../events.js";
import { accountPrincipal } from "../orchestrator/ownership.js";
import { recoveryEvidenceStream } from "../orchestrator/recovery-evidence.js";
import {
	type Organizations,
	organizationStream,
} from "../organizations/index.js";
import { isCredentialAuditEvent } from "../projections/credential-audit.js";
import { type AuditScope, createDescriber } from "./describe.js";

type Journal = Pick<EventStore, "read">;

export interface AuditTrailOptions {
	readonly tenant: string;
	readonly organizations: Pick<Organizations, "get">;
	readonly journal: Journal;
	readonly deployments: Journal;
}

export interface AuditTrail {
	search(organization: string, query: ParsedAuditQuery): Promise<AuditPage>;
}

type Place = Readonly<{ at: string; seq: number; stream: string }>;
type Source = Readonly<{
	store: Journal;
	stream: string;
	scope: AuditScope;
	holds: (event: EventEnvelope) => boolean;
}>;
type Span = {
	readonly organization: string;
	readonly from: number;
	until: number;
};
type Found = Readonly<{ place: Place; event: AuditEvent }>;

const PAGE_EVENTS = 50;
const HELD_EVENTS = 1_000;

function newestFirst(left: Place, right: Place): number {
	return (
		compareCodeUnits(right.at, left.at) ||
		compareCodeUnits(right.stream, left.stream) ||
		right.seq - left.seq
	);
}

const newest = (found: readonly Found[]) =>
	[...found]
		.sort((left, right) => newestFirst(left.place, right.place))
		.slice(0, PAGE_EVENTS + 1);

function cursorOf({ at, seq, stream }: Place): string {
	return `${at}~${seq}~${stream}`;
}

function placeOf(cursor: string): Place {
	const [at = "", seq = "", ...stream] = cursor.split("~");
	return { at, seq: Number(seq), stream: stream.join("~") };
}

function matcher(query: ParsedAuditQuery) {
	const { actor, resource, action, from, until } = query;
	const holds = (
		wanted: string | undefined,
		...values: readonly (string | undefined)[]
	) =>
		wanted === undefined ||
		values.some((value) => value?.toLowerCase().includes(wanted.toLowerCase()));
	return (event: AuditEvent) => {
		const minute = event.at.slice(0, "0000-00-00T00:00".length);
		return (
			(from === undefined || minute >= from) &&
			(until === undefined || minute <= until) &&
			holds(actor, event.actor.id, event.onBehalfOf?.id) &&
			holds(resource, event.resource.id, event.project) &&
			holds(action, event.action)
		);
	};
}

function assignments() {
	const spans = new Map<string, Span[]>();
	const during = (span: Span, at: number) =>
		at >= span.from && at <= span.until;
	return {
		of: (organization: string) =>
			[...spans]
				.filter(([, held]) =>
					held.some((span) => span.organization === organization),
				)
				.map(([project]) => project),
		note({ type, data, ts }: EventEnvelope) {
			if (
				!isJsonObject(data) ||
				!isJsonString(data.project) ||
				!isJsonString(data.organization)
			)
				return;
			const at = Date.parse(ts);
			const held = spans.get(data.project) ?? [];
			const last = held.at(-1);
			if (last) last.until = Math.min(last.until, at);
			if (type === "organization.ProjectAssigned")
				spans.set(data.project, [
					...held,
					{
						organization: data.organization,
						from: at,
						until: Number.POSITIVE_INFINITY,
					},
				]);
		},
		holds(organization: string, project: string, current: boolean, ts: string) {
			const holders = (spans.get(project) ?? []).filter((span) =>
				during(span, Date.parse(ts)),
			);
			return holders.length === 0
				? current
				: holders.some((span) => span.organization === organization);
		},
	};
}

export function openAuditTrail(options: AuditTrailOptions): AuditTrail {
	const { tenant, organizations, journal, deployments } = options;

	async function* eventsOf({ store, stream }: Source) {
		for await (const event of store.read(stream))
			if (event.tenant === tenant) yield event;
	}

	async function sourcesOf(id: string, projects: ReadonlySet<string>) {
		const organization: Source = {
			store: journal,
			stream: organizationStream(tenant),
			scope: { kind: "organization", id },
			holds: ({ data }) => isJsonObject(data) && data.organization === id,
		};
		const reviews: Source = {
			...organization,
			stream: capabilityRegistryStream(tenant, id),
			holds: () => true,
		};
		const assigned = assignments();
		for await (const event of eventsOf(organization)) assigned.note(event);
		const ofProjects = [...new Set([...projects, ...assigned.of(id)])].flatMap(
			(project) =>
				[`deployment:${project}`, recoveryEvidenceStream(project)].map(
					(stream): Source => ({
						store: deployments,
						stream,
						scope: { kind: "project", id: project },
						holds: ({ ts }) =>
							assigned.holds(id, project, projects.has(project), ts),
					}),
				),
		);
		return [organization, reviews, ...ofProjects];
	}

	async function erasedIn(sources: readonly Source[]) {
		const erased = new Set<string>();
		for (const source of sources)
			for await (const event of eventsOf(source))
				for (const subject of foldErasedSubjects([event]))
					erased.add(accountPrincipal(subject).id);
		return erased;
	}

	return {
		async search(id, query) {
			const { workspaces } = await organizations.get(id, "administer");
			const sources = await sourcesOf(
				id,
				new Set(workspaces.flatMap(({ projects }) => projects)),
			);
			const erased = await erasedIn(sources);
			const matches = matcher(query);
			const before =
				query.before === undefined ? undefined : placeOf(query.before);
			let found: Found[] = [];

			for (const source of sources) {
				const { stream } = source;
				const describe = createDescriber(source.scope, (principal) =>
					erased.has(accountPrincipal(principal).id),
				);
				for await (const event of eventsOf(source)) {
					const described = describe(event);
					const place = { at: described.at, seq: event.seq, stream };
					if (
						!source.holds(event) ||
						(before !== undefined && newestFirst(before, place) >= 0) ||
						(query.credentials === true && !isCredentialAuditEvent(event)) ||
						!matches(described)
					)
						continue;
					found.push({ place, event: described });
					if (found.length >= HELD_EVENTS) found = newest(found);
				}
			}

			const page = newest(found);
			const last = page[PAGE_EVENTS - 1];
			return {
				events: page.slice(0, PAGE_EVENTS).map(({ event }) => event),
				...(page.length > PAGE_EVENTS &&
					last && { older: cursorOf(last.place) }),
			};
		},
	};
}
