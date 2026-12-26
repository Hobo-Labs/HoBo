import type { EventEnvelope } from "@hobo/core";
import {
	parseProjectArchived,
	parseProjectConfigured,
	parseProjectCreated,
	parseProjectDeleted,
	parseProjectDeletionFailed,
	parseProjectDeletionRequested,
	parseProjectRenamed,
	parseProjectRestored,
	parseProjectTornDown,
} from "../_generated/cue/projects/parse.js";
import type {
	ProjectArchived,
	ProjectConfigured,
	ProjectCreated,
	ProjectDeleted,
	ProjectDeletionFailed,
	ProjectDeletionRequested,
	ProjectRenamed,
	ProjectRestored,
	ProjectTornDown,
} from "../_generated/cue/projects/types.js";
import { unreadable } from "./errors.js";

export type ProjectFact =
	| { readonly type: "project.Created"; readonly data: ProjectCreated }
	| { readonly type: "project.Renamed"; readonly data: ProjectRenamed }
	| { readonly type: "project.Configured"; readonly data: ProjectConfigured }
	| { readonly type: "project.Archived"; readonly data: ProjectArchived }
	| { readonly type: "project.Restored"; readonly data: ProjectRestored }
	| {
			readonly type: "project.DeletionRequested";
			readonly data: ProjectDeletionRequested;
	  }
	| {
			readonly type: "project.DeletionFailed";
			readonly data: ProjectDeletionFailed;
	  }
	| { readonly type: "project.TornDown"; readonly data: ProjectTornDown }
	| { readonly type: "project.Deleted"; readonly data: ProjectDeleted };

export type DeletionStep = Readonly<{
	id: string;
	at: string;
	destroyed: readonly string[];
	tornDown: boolean;
}>;

export type RecordedDeletion = DeletionStep &
	(
		| { readonly status: "pending" }
		| { readonly status: "deleted" }
		| {
				readonly status: "failed";
				readonly reason: string;
				readonly remaining: readonly string[];
				readonly missingEvidence: readonly string[];
		  }
	);

export type ProjectRecord = Readonly<{
	organization: string;
	project: string;
	incarnation: number;
	name: string;
	description: string;
	protected: boolean;
	archived: boolean;
	deletion?: RecordedDeletion;
}>;

export type ProjectRecords = Map<string, ProjectRecord>;

export function projectStream(tenant: string): string {
	return `projects:${tenant}`;
}

export function recordKey(organization: string, project: string): string {
	return `${organization}/${project}`;
}

export function newRecord(
	organization: string,
	project: string,
	name = project,
	incarnation = 0,
): ProjectRecord {
	return {
		organization,
		project,
		incarnation,
		name,
		description: "",
		protected: false,
		archived: false,
	};
}

export function parseFact({
	type,
	data,
}: Pick<EventEnvelope, "type" | "data">): ProjectFact {
	switch (type) {
		case "project.Created":
			return { type, data: parseProjectCreated(data) };
		case "project.Renamed":
			return { type, data: parseProjectRenamed(data) };
		case "project.Configured":
			return { type, data: parseProjectConfigured(data) };
		case "project.Archived":
			return { type, data: parseProjectArchived(data) };
		case "project.Restored":
			return { type, data: parseProjectRestored(data) };
		case "project.DeletionRequested":
			return { type, data: parseProjectDeletionRequested(data) };
		case "project.DeletionFailed":
			return { type, data: parseProjectDeletionFailed(data) };
		case "project.TornDown":
			return { type, data: parseProjectTornDown(data) };
		case "project.Deleted":
			return { type, data: parseProjectDeleted(data) };
		default:
			throw unreadable();
	}
}

function unfinished(
	{ deletion }: ProjectRecord,
	id: string,
): Exclude<RecordedDeletion, { status: "deleted" }> {
	if (deletion?.id !== id || deletion.status === "deleted") throw unreadable();
	return deletion;
}

function changed(
	record: ProjectRecord,
	fact: ProjectFact,
	{ ts: at, seq }: Pick<EventEnvelope, "ts" | "seq">,
): ProjectRecord {
	switch (fact.type) {
		case "project.Created":
			return newRecord(
				record.organization,
				record.project,
				fact.data.name,
				seq,
			);
		case "project.Renamed":
			return { ...record, name: fact.data.name };
		case "project.Configured":
			return {
				...record,
				description: fact.data.description,
				protected: fact.data.protected,
			};
		case "project.Archived":
			return { ...record, archived: true };
		case "project.Restored":
			return { ...record, archived: false };
		case "project.DeletionRequested":
			if (record.deletion?.status === "pending") throw unreadable();
			return {
				...record,
				deletion: {
					status: "pending",
					id: fact.data.deletion,
					at,
					destroyed: record.deletion?.destroyed ?? [],
					tornDown: record.deletion?.tornDown ?? false,
				},
			};
		case "project.DeletionFailed": {
			const { deletion, reason, remaining, missingEvidence } = fact.data;
			const { destroyed, tornDown } = unfinished(record, deletion);
			return {
				...record,
				deletion: {
					status: "failed",
					id: deletion,
					at,
					reason,
					remaining,
					missingEvidence,
					destroyed: [...destroyed, ...fact.data.destroyed],
					tornDown,
				},
			};
		}
		case "project.TornDown": {
			const deletion = unfinished(record, fact.data.deletion);
			return {
				...record,
				deletion: {
					status: "pending",
					id: deletion.id,
					at,
					destroyed: [...deletion.destroyed, ...fact.data.destroyed],
					tornDown: true,
				},
			};
		}
		case "project.Deleted": {
			const { id, destroyed, tornDown } = unfinished(
				record,
				fact.data.deletion,
			);
			return {
				...record,
				incarnation: seq,
				deletion: { status: "deleted", id, at, destroyed, tornDown },
			};
		}
	}
}

export function currentRecord(
	records: ProjectRecords,
	organization: string,
	project: string,
): ProjectRecord {
	const held = records.get(recordKey(organization, project));
	return held === undefined || held.deletion?.status === "deleted"
		? newRecord(organization, project, project, held?.incarnation)
		: held;
}

export function applyFact(
	records: ProjectRecords,
	fact: ProjectFact,
	event: Pick<EventEnvelope, "ts" | "seq">,
): ProjectRecord {
	const { organization, project } = fact.data;
	const next = changed(
		currentRecord(records, organization, project),
		fact,
		event,
	);
	records.set(recordKey(organization, project), next);
	return next;
}
