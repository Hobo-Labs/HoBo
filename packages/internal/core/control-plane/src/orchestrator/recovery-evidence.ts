import type { EventStore, PrincipalRef } from "@hobo/core";
import { emit } from "@hobo/core";
import type { ParsedRecoveryEvidence } from "../_generated/cue/hobo/parse.js";
import type { RecoveryEvidenceRecord } from "../_generated/cue/hobo/types.js";
import { recoveryEvidenceRecorded } from "../events.js";
import type { ResourcePlan } from "../plan-types.js";
import { collectStream } from "../store/index.js";
import type { RecordedResource } from "./desired-state.js";

const STATELESS_PORTS: ReadonlySet<string> = new Set([
	"compute",
	"endpoint",
	"http-service",
	"network",
	"route",
	"schedule",
	"service",
]);

export interface RecoverySubject {
	readonly resourceId: string;
	readonly subject: string;
}

export interface RecoveryAdmission {
	readonly missing: readonly string[];
	readonly records: readonly RecoveryEvidenceRecord[];
}

export function requiresRecoveryEvidence(
	resource: Pick<ResourcePlan, "port">,
): boolean {
	return !STATELESS_PORTS.has(resource.port.replace(/^hobo:/u, ""));
}

export function provisionedRecoverySubjects(
	resources: readonly ResourcePlan[],
	recorded: ReadonlyMap<string, RecordedResource>,
): RecoverySubject[] {
	return resources.filter(requiresRecoveryEvidence).flatMap((resource) => {
		const subject = recorded.get(resource.name)?.provisionedEventId;
		return subject === undefined
			? []
			: [{ resourceId: resource.name, subject }];
	});
}

export function admitRecoveryEvidence(
	deploymentId: string,
	subjects: readonly RecoverySubject[],
	supplied: readonly ParsedRecoveryEvidence[] = [],
): RecoveryAdmission {
	const missing: string[] = [];
	const records: RecoveryEvidenceRecord[] = [];
	for (const { resourceId, subject } of subjects) {
		const evidence = supplied.find((entry) => entry.resourceId === resourceId);
		if (evidence === undefined) missing.push(resourceId);
		else records.push({ deploymentId, subject, evidence });
	}
	return { missing: missing.sort(), records };
}

export function recoveryEvidenceStream(deploymentId: string): string {
	return `recovery-evidence:${deploymentId}`;
}

export async function recordRecoveryEvidence(
	store: EventStore,
	deploymentId: string,
	subjects: readonly RecoverySubject[],
	supplied: readonly ParsedRecoveryEvidence[],
	ctx: {
		readonly tenant: string;
		readonly actor: PrincipalRef;
		readonly correlationId?: string;
	},
): Promise<readonly string[]> {
	const { missing, records } = admitRecoveryEvidence(
		deploymentId,
		subjects,
		supplied,
	);
	if (missing.length > 0 || records.length === 0) return missing;
	const stream = recoveryEvidenceStream(deploymentId);
	const events = await collectStream(store, stream);
	await emit(store, stream, records.map(recoveryEvidenceRecorded), {
		expectedSeq: events.at(-1)?.seq ?? 0,
		...ctx,
	});
	return missing;
}
