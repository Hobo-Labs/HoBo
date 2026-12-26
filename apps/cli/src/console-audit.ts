import {
	CLOUD_EVENTS,
	collectStream,
	type DeploymentOwnership,
	deploymentStreamId,
	foldDeploymentOwnership,
	recoveryEvidenceStream,
	samePrincipal,
} from "@hobo/control-plane";
import { type AuditTrail, openAuditTrail } from "@hobo/control-plane/audit";
import {
	type OrganizationMember,
	type Organizations,
	organizationStream,
} from "@hobo/control-plane/organizations";
import type { EventEnvelope, EventStore } from "@hobo/core";
import { isJsonObject, isJsonString } from "@hobo/core/json";
import type { ConsoleAudit } from "@hobo/ui-control-api/console-pages";

type Reader = Pick<EventStore, "read">;
type Tenure = { ownership: DeploymentOwnership; events: EventEnvelope[] };

const OWNERSHIP_EVENTS: ReadonlySet<string> = new Set([
	CLOUD_EVENTS.DeploymentImported,
	CLOUD_EVENTS.DeploymentHeld,
	CLOUD_EVENTS.DeploymentRequested,
	CLOUD_EVENTS.DeploymentClaimed,
]);

function continues(
	{ holder, holderIdentity }: DeploymentOwnership,
	next: DeploymentOwnership,
	claimed: boolean,
): boolean {
	if (holder === undefined) return true;
	if (next.holder === undefined || !samePrincipal(holder, next.holder))
		return false;
	return holderIdentity === undefined
		? next.holderIdentity === undefined || !claimed
		: holderIdentity.issuer === next.holderIdentity?.issuer &&
				holderIdentity.tenant === next.holderIdentity.tenant;
}

function tenuresOf(events: readonly EventEnvelope[]): Tenure[] {
	const changes: EventEnvelope[] = [];
	let current: Tenure = { ownership: {}, events: [] };
	const tenures = [current];
	for (const event of events) {
		if (OWNERSHIP_EVENTS.has(event.type)) {
			changes.push(event);
			const ownership = foldDeploymentOwnership(changes);
			const claimed = event.type === CLOUD_EVENTS.DeploymentClaimed;
			if (continues(current.ownership, ownership, claimed))
				current.ownership = ownership;
			else {
				current = { ownership, events: [] };
				tenures.push(current);
			}
		}
		current.events.push(event);
	}
	return tenures;
}

async function membershipsOf(journal: Reader, tenant: string, id: string) {
	const changes = new Map<string, { at: number; joined: boolean }[]>();
	for await (const { type, ts, data } of journal.read(
		organizationStream(tenant),
	)) {
		if (!isJsonObject(data) || data.organization !== id) continue;
		const principal = data.owner ?? data.principal;
		if (!isJsonString(principal)) continue;
		changes.set(principal, [
			...(changes.get(principal) ?? []),
			{ at: Date.parse(ts), joined: type !== "organization.MemberRemoved" },
		]);
	}
	return (at: number) =>
		[...changes]
			.filter(
				([, known]) =>
					(known.filter((change) => change.at <= at).at(-1) ?? known[0])
						?.joined,
			)
			.map(([principal]) => principal);
}

export function openConsoleAudit(
	input: Readonly<{
		member: OrganizationMember;
		organizations: Pick<Organizations, "get" | "list">;
		journal: Reader;
		deployments: Reader;
		holds: (
			ownership: DeploymentOwnership,
			member: OrganizationMember,
		) => boolean;
	}>,
): ConsoleAudit {
	const { organizations, journal, deployments, holds } = input;
	const { tenant } = input.member;
	const trail: AuditTrail = {
		async search(id, query) {
			await organizations.get(id, "administer");
			const membersAt = await membershipsOf(journal, tenant, id);
			const heldAt = ({ ownership }: Tenure, at: number) =>
				membersAt(at).some((principal) =>
					holds(ownership, { tenant, principal }),
				);
			const readTenures = async (project: string) =>
				tenuresOf(
					await collectStream(deployments, deploymentStreamId(project)),
				);

			async function* readDeployment(project: string) {
				for (const tenure of await readTenures(project))
					for (const event of tenure.events)
						if (
							event.type === CLOUD_EVENTS.SubjectErasureRequested ||
							heldAt(tenure, Date.parse(event.ts))
						)
							yield event;
			}

			async function* readEvidence(project: string) {
				const tenures = (await readTenures(project)).map((tenure, index) => ({
					tenure,
					from:
						index === 0
							? Number.NEGATIVE_INFINITY
							: Date.parse(tenure.events[0]?.ts ?? ""),
				}));
				for await (const event of deployments.read(
					recoveryEvidenceStream(project),
				)) {
					const at = Date.parse(event.ts);
					const holding = tenures.filter(
						({ from }, index) =>
							from <= at && at <= (tenures[index + 1]?.from ?? at),
					);
					if (holding.every(({ tenure }) => heldAt(tenure, at))) yield event;
				}
			}

			const evidence = recoveryEvidenceStream("");
			return openAuditTrail({
				tenant,
				organizations,
				journal,
				deployments: {
					read: (stream) =>
						stream.startsWith(evidence)
							? readEvidence(stream.slice(evidence.length))
							: readDeployment(stream.slice(deploymentStreamId("").length)),
				},
			}).search(id, query);
		},
	};
	return { organizations, trail };
}
