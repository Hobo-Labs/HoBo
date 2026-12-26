import type {
	DurableEventStore,
	EventEnvelope,
	PrincipalRef,
} from "@hobo/core";
import { collectUnique } from "@hobo/core/collect-unique";
import type { PrivateEntry } from "../_generated/cue/catalogs/types.js";
import type { ParsedOrganization } from "../_generated/cue/organizations/parse.js";
import type { MatchSelection } from "../cd/resolved-set.js";
import { CLOUD_EVENTS } from "../events.js";
import { recordedResources } from "../orchestrator/desired-state.js";
import {
	type AccountIdentity,
	accountPrincipal,
	ERASED_PRINCIPAL_PREFIX,
	foldDeploymentOwnership,
	mayAccessDeployment,
} from "../orchestrator/ownership.js";
import { readOrganizations } from "../organizations/journal.js";
import type { MatchDecided } from "../plan-types.js";
import {
	governRegistry,
	installedProviders,
	type PlannerRegistry,
} from "../registry/catalog.js";
import { collectStream } from "../store/index.js";
import { readableDefinitions } from "./entry.js";
import { emptyCatalog, readCatalogs } from "./events.js";
import { refusalText, sharedStanding } from "./standing.js";

export interface PlanningScope {
	readonly tenant: string;
	readonly actor: PrincipalRef;
	readonly identity?: AccountIdentity;
	readonly deploymentId: string;
	readonly history?: readonly EventEnvelope[];
	readonly running?: ReadonlyMap<string, SuppliedProvider>;
}

export type SuppliedProvider = Readonly<{ id: string; organization?: string }>;

export interface CatalogAuthority {
	planning(
		registry: PlannerRegistry,
		scope: PlanningScope,
	): Promise<PlannerRegistry>;
	teardown(
		registry: PlannerRegistry,
		scope: PlanningScope,
	): Promise<PlannerRegistry>;
}

function accounts({ id, delegatedBy }: PrincipalRef): string[] {
	return [
		accountPrincipal(id).id,
		...(delegatedBy ? accounts(delegatedBy) : []),
	];
}

function governing(
	organizations: readonly ParsedOrganization[],
	{ actor, deploymentId }: PlanningScope,
) {
	const live = organizations.filter(({ members }) =>
		members.some(
			({ principal }) => !principal.startsWith(ERASED_PRINCIPAL_PREFIX),
		),
	);
	const holders = live.filter(({ workspaces }) =>
		workspaces.some(({ projects }) => projects.includes(deploymentId)),
	);
	if (holders.length > 0) return { holds: true, organizations: holders };
	const acting = new Set(accounts(actor));
	return {
		holds: false,
		organizations: live.filter(({ members }) =>
			members.some(({ principal }) =>
				acting.has(accountPrincipal(principal).id),
			),
		),
	};
}

type OwnEntry = PrivateEntry & Readonly<{ organization: string }>;

const definitionsOf = (entries: readonly OwnEntry[]) =>
	entries.flatMap(({ entry, organization }) =>
		readableDefinitions(entry).map((definition) => ({
			...definition,
			organization,
		})),
	);

export function suppliedBy(
	matches: readonly MatchSelection[],
): ReadonlyMap<string, SuppliedProvider> {
	const collected = collectUnique(
		matches,
		({ resource }) => resource,
		() => false,
	);
	if (collected.kind === "conflict") throw collected.error;
	const supplied = new Map<string, SuppliedProvider>();
	for (const [
		resource,
		{ providerId: id, catalogOrganization },
	] of collected.entries)
		supplied.set(resource, {
			id,
			...(catalogOrganization !== undefined && {
				organization: catalogOrganization,
			}),
		});
	return supplied;
}

function runningOn(
	history: readonly EventEnvelope[],
): ReadonlyMap<string, SuppliedProvider> {
	const running = new Map<string, SuppliedProvider>();
	for (const [resource, { state, providerId }] of recordedResources(history)) {
		if (state === "Destroyed" || providerId === undefined) continue;
		const decision = history
			.filter(({ type }) => type === CLOUD_EVENTS.MatchDecided)
			.map(({ data }) => data as MatchDecided)
			.reverse()
			.find(
				(held) => held.resource === resource && held.providerId === providerId,
			);
		running.set(resource, {
			id: providerId,
			...(decision?.catalogOrganization === undefined
				? undefined
				: { organization: decision.catalogOrganization }),
		});
	}
	return running;
}

const sameSupply = (
	left: SuppliedProvider | undefined,
	right: SuppliedProvider,
): boolean => left?.id === right.id && left.organization === right.organization;

export function openCatalogAuthority({
	store,
}: {
	readonly store: Pick<DurableEventStore, "read">;
}): CatalogAuthority {
	async function read(tenant: string) {
		const { organizations } = await readOrganizations(store, tenant);
		if (organizations.size === 0) return undefined;
		const { catalogs } = await readCatalogs(store, tenant);
		return {
			organizations: [...organizations.values()],
			catalogOf: (id: string) => catalogs.get(id) ?? emptyCatalog(id),
		};
	}

	const runningFor = async ({
		tenant,
		actor,
		identity,
		deploymentId,
		history,
		running,
	}: PlanningScope) => {
		if (running !== undefined) return running;
		if (history !== undefined) return runningOn(history);
		const recorded = await collectStream(store, `deployment:${deploymentId}`);
		const own = recorded.filter((event) => event.tenant === tenant);
		return own.length < recorded.length ||
			!mayAccessDeployment(foldDeploymentOwnership(own), actor, identity)
			? undefined
			: runningOn(own);
	};

	return {
		async planning(registry, scope) {
			const held = await read(scope.tenant);
			if (held === undefined) return registry;
			const running = await runningFor(scope);
			if (running === undefined) return registry;
			const { holds, organizations } = governing(held.organizations, scope);
			const suppliers = new Set(
				[...running.values()]
					.filter(({ organization }) => organization !== undefined)
					.map(({ id, organization }) => `${organization}/${id}`),
			);
			if (organizations.length === 0 && suppliers.size === 0) return registry;
			const governors = organizations.map(({ id, name }) => ({
				id,
				name,
				catalog: held.catalogOf(id),
			}));
			const installed = installedProviders(registry);
			const own = holds
				? governors.flatMap(({ id, name, catalog }) =>
						catalog.private
							.filter(
								({ entry }) =>
									entry.kind === "provider" &&
									(!installed.has(entry.id) ||
										suppliers.has(`${id}/${entry.id}`)),
							)
							.map((entry) => ({ ...entry, name, organization: id })),
					)
				: [];
			const shared = new Set(registry.providers());
			const ruling = (supplied: SuppliedProvider, inUse: boolean) => {
				if (supplied.organization === undefined && shared.has(supplied.id)) {
					for (const { name, catalog } of governors) {
						const refused = refusalText(
							name,
							supplied.id,
							sharedStanding(catalog, { kind: "provider", id: supplied.id }),
							inUse,
						);
						if (refused !== undefined) return refused;
					}
					return undefined;
				}
				const mine = own.find((entry) =>
					sameSupply(supplied, {
						id: entry.entry.id,
						organization: entry.organization,
					}),
				);
				return mine === undefined
					? `${supplied.id} is not available to this project.`
					: refusalText(
							mine.name,
							mine.entry.title,
							{ ...mine, decided: true },
							inUse,
						);
			};
			return governRegistry(registry, definitionsOf(own), (id, resource) => {
				const organization = own.find(
					({ entry }) => entry.id === id,
				)?.organization;
				const candidate = { id, ...(organization && { organization }) };
				const current = running.get(resource);
				if (current === undefined) return ruling(candidate, false);
				return (
					ruling(current, true) ??
					(sameSupply(current, candidate)
						? undefined
						: `${resource} already runs on ${current.id}.`)
				);
			});
		},
		async teardown(registry, scope) {
			const held = await read(scope.tenant);
			if (held === undefined) return registry;
			const running = await runningFor(scope);
			if (running === undefined) return registry;
			const own = new Map<string, OwnEntry>();
			for (const { id, organization } of running.values()) {
				const supplied =
					organization === undefined
						? undefined
						: held
								.catalogOf(organization)
								.private.find(({ entry }) => entry.id === id);
				if (organization !== undefined && supplied !== undefined)
					own.set(id, { ...supplied, organization });
			}
			return governRegistry(
				registry,
				definitionsOf([...own.values()]),
				(id, resource) => {
					const current = running.get(resource);
					return current === undefined || current.id === id
						? undefined
						: `${resource} runs on ${current.id}.`;
				},
			);
		},
	};
}
