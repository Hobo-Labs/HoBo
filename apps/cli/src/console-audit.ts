import { isDeepStrictEqual } from "node:util";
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
	importer: DeploymentOwnership["owner"],
	next: DeploymentOwnership,
	claimed: boolean,
): boolean {
	if (holder === undefined)
		return (
			importer === undefined ||
			next.holder === undefined ||
			(!claimed && samePrincipal(importer, next.holder))
		);
	if (next.holder === undefined || !samePrincipal(holder, next.holder))
		return false;
	return holderIdentity === undefined
		? next.holderIdentity === undefined || !claimed
		: isDeepStrictEqual(holderIdentity, next.holderIdentity);
}

function tenuresOf(events: readonly EventEnvelope[]): Tenure[] {
	const changes: EventEnvelope[] = [];
	let importer: DeploymentOwnership["owner"];
	let current: Tenure = { ownership: {}, events: [] };
	const tenures = [current];
	for (const event of events) {
		if (OWNERSHIP_EVENTS.has(event.type)) {
			const ownership = foldDeploymentOwnership([...changes, event]);
			if (!isDeepStrictEqual(ownership, current.ownership)) {
				changes.push(event);
				const claimed = event.type === CLOUD_EVENTS.DeploymentClaimed;
				if (continues(current.ownership, importer, ownership, claimed))
					current.ownership = ownership;
				else {
					current = { ownership, events: [] };
					tenures.push(current);
				}
				importer ??= ownership.owner;
			}
		}
		current.events.push(event);
	}
	return tenures;
}

async function membershipsOf(journal: Reader, tenant: string, id: string) {
	const changes = new Map<string, { at: number; joined: boolean }[]>();
	const assigners = new Map<string, Set<string>>();
	for await (const { type, ts, actor, data } of journal.read(
		organizationStream(tenant),
	)) {
		if (!isJsonObject(data) || data.organization !== id) continue;
		if (type === "organization.ProjectAssigned" && isJsonString(data.project))
			assigners.set(
				data.project,
				(assigners.get(data.project) ?? new Set()).add(actor.id),
			);
		const principal = data.owner ?? data.principal;
		if (!isJsonString(principal)) continue;
		const known = changes.get(principal) ?? [];
		known.push({
			at: Date.parse(ts),
			joined: type !== "organization.MemberRemoved",
		});
		changes.set(principal, known);
	}
	return {
		principals: [...changes.keys()],
		wasMember(principal: string, project: string, at: number) {
			const last = changes
				.get(principal)
				?.filter((change) => change.at <= at)
				.at(-1);
			return last?.joined ?? assigners.get(project)?.has(principal) ?? false;
		},
	};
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
			const { principals, wasMember } = await membershipsOf(
				journal,
				tenant,
				id,
			);
			const readTenures = async (project: string) => {
				const events = await collectStream(
					deployments,
					deploymentStreamId(project),
				);
				return tenuresOf(events).map(({ ownership, events }, index) => {
					const holders = principals.filter((principal) =>
						holds(ownership, { tenant, principal }),
					);
					return {
						events,
						from:
							index === 0
								? Number.NEGATIVE_INFINITY
								: Date.parse(events[0]?.ts ?? ""),
						heldAt: (at: number) =>
							holders.some((principal) => wasMember(principal, project, at)),
					};
				});
			};

			async function* readDeployment(project: string) {
				for (const { events, heldAt } of await readTenures(project))
					for (const event of events)
						if (
							event.type === CLOUD_EVENTS.SubjectErasureRequested ||
							heldAt(Date.parse(event.ts))
						)
							yield event;
			}

			async function* readEvidence(project: string) {
				const recorded = await collectStream(
					deployments,
					recoveryEvidenceStream(project),
				);
				const tenures = await readTenures(project);
				for (const event of recorded) {
					const at = Date.parse(event.ts);
					const covering = tenures.filter(
						({ from }, index) =>
							from <= at && at <= (tenures[index + 1]?.from ?? at),
					);
					if (covering.every(({ heldAt }) => heldAt(at))) yield event;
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
