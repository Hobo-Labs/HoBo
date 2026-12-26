import {
	CLOUD_EVENTS,
	collectStream,
	type DeploymentOwnership,
	deploymentStreamId,
	foldDeploymentOwnership,
	recoveryEvidenceStream,
} from "@hobo/control-plane";
import { type AuditTrail, openAuditTrail } from "@hobo/control-plane/audit";
import type {
	OrganizationMember,
	Organizations,
} from "@hobo/control-plane/organizations";
import type { EventEnvelope, EventStore } from "@hobo/core";
import type { ConsoleAudit } from "@hobo/ui-control-api/console-pages";

type Reader = Pick<EventStore, "read">;
type Holds = (
	ownership: DeploymentOwnership,
	member: OrganizationMember,
) => boolean;

const OWNERSHIP_EVENTS: ReadonlySet<string> = new Set([
	CLOUD_EVENTS.DeploymentImported,
	CLOUD_EVENTS.DeploymentHeld,
	CLOUD_EVENTS.DeploymentRequested,
	CLOUD_EVENTS.DeploymentClaimed,
]);

function heldEvents(
	events: readonly EventEnvelope[],
	holds: (ownership: DeploymentOwnership) => boolean,
) {
	const changes: EventEnvelope[] = [];
	const unheld: EventEnvelope[] = [];
	const shown: EventEnvelope[] = [];
	let held: boolean | undefined;
	for (const event of events) {
		if (OWNERSHIP_EVENTS.has(event.type)) {
			changes.push(event);
			const ownership = foldDeploymentOwnership(changes);
			if (ownership.holder !== undefined) held = holds(ownership);
		}
		if (held === undefined) unheld.push(event);
		else {
			if (held) shown.push(...unheld);
			unheld.length = 0;
			if (held || event.type === CLOUD_EVENTS.SubjectErasureRequested)
				shown.push(event);
		}
	}
	return { shown, held: held === true };
}

export function openConsoleAudit(
	input: Readonly<{
		member: OrganizationMember;
		organizations: Organizations;
		journal: Reader;
		deployments: Reader;
		holds: Holds;
	}>,
): ConsoleAudit {
	const { organizations, journal, deployments, holds } = input;
	const { tenant } = input.member;
	const trail: AuditTrail = {
		async search(id, query) {
			const { members } = await organizations.get(id, "administer");
			const byMember = (ownership: DeploymentOwnership) =>
				members.some(({ principal }) =>
					holds(ownership, { tenant, principal }),
				);
			const readHeld = async (project: string) =>
				heldEvents(
					await collectStream(deployments, deploymentStreamId(project)),
					byMember,
				);
			const evidence = recoveryEvidenceStream("");
			return openAuditTrail({
				tenant,
				organizations,
				journal,
				deployments: {
					async *read(stream) {
						if (!stream.startsWith(evidence)) {
							const project = stream.slice(deploymentStreamId("").length);
							yield* (await readHeld(project)).shown;
						} else if ((await readHeld(stream.slice(evidence.length))).held)
							yield* deployments.read(stream);
					},
				},
			}).search(id, query);
		},
	};
	return { organizations, trail };
}
