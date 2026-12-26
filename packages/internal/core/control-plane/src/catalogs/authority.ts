import type {
	DurableEventStore,
	EventEnvelope,
	PrincipalRef,
} from "@hobo/core";
import { collectUnique } from "@hobo/core/collect-unique";
import { isJsonObject } from "@hobo/core/json";
import type {
	CatalogEntry,
	PrivateEntry,
} from "../_generated/cue/catalogs/types.js";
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
import type { MatchDecided, ResourcePlan } from "../plan-types.js";
import {
	governRegistry,
	installedProviders,
	type PlannerRegistry,
	type ResourceDefinition,
} from "../registry/catalog.js";
import { collectStream } from "../store/index.js";
import { readableDefinitions } from "./entry.js";
import { CatalogError } from "./errors.js";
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

type Placement = Pick<ResourcePlan, "port" | "productId" | "region">;
type RunningProvider = SuppliedProvider & { readonly placement?: Placement };

const samePlacement = (left: Placement, right: Placement): boolean =>
	left.port === right.port &&
	left.region === right.region &&
	left.productId === right.productId;

function decisionBoundary(
	history: readonly EventEnvelope[],
	resource: string,
	end: number,
): number {
	const applied = history[end];
	if (!applied || !isJsonObject(applied.data)) return history.length;
	const { execId, failureEventId, specHash } = applied.data;
	const before =
		applied.type === CLOUD_EVENTS.ResourceReconciled
			? history.findIndex(({ id }) => id === failureEventId)
			: end;
	if (before < 0 || before > end)
		throw new CatalogError(
			"entry-changed",
			"The applied operation cannot be located.",
		);
	for (let i = before - 1; i >= 0; i--) {
		const event = history[i];
		if (
			!event ||
			!isJsonObject(event.data) ||
			event.data.resourceId !== resource
		)
			continue;
		if (
			event.type === CLOUD_EVENTS.ResourceProvisioned ||
			event.type === CLOUD_EVENTS.ResourceDestroyed
		)
			break;
		if (event.type !== CLOUD_EVENTS.ResourceProvisioning) continue;
		if (
			(execId !== undefined && event.data.execId !== execId) ||
			(specHash !== undefined &&
				event.data.specHash !== undefined &&
				event.data.specHash !== specHash)
		)
			throw new CatalogError(
				"entry-changed",
				"The applied operation does not match its start.",
			);
		return i;
	}
	return before;
}

function runningOn(
	history: readonly EventEnvelope[],
): ReadonlyMap<string, RunningProvider> {
	const running = new Map<string, RunningProvider>();
	for (const [resource, recorded] of recordedResources(history)) {
		const { state, providerId, plan, provisionedEventId } = recorded;
		if (state === "Destroyed" || providerId === undefined) continue;
		const end = history.findIndex(({ id }) => id === provisionedEventId);
		const touches = ({ data }: EventEnvelope) =>
			isJsonObject(data) && data.resourceId === resource;
		const removed = history.reduce(
			(last, event, index) =>
				event.type === CLOUD_EVENTS.ResourceDestroyed && touches(event)
					? index
					: last,
			-1,
		);
		const decidedBefore = (boundary: number) =>
			history
				.slice(0, boundary)
				.filter(({ type }) => type === CLOUD_EVENTS.MatchDecided)
				.map(({ data }) => data as MatchDecided)
				.reverse()
				.find(
					(held) =>
						held.resource === resource && held.providerId === providerId,
				);
		const attempts = history.flatMap((event, index) =>
			index > Math.max(end, removed) &&
			event.type === CLOUD_EVENTS.ResourceProvisioning &&
			touches(event)
				? [decidedBefore(index)]
				: [],
		);
		const decision =
			end >= 0
				? decidedBefore(decisionBoundary(history, resource, end))
				: (attempts.at(-1) ?? decidedBefore(history.length));
		const certain =
			decision !== undefined &&
			(end >= 0 || attempts.length > 0) &&
			(plan === undefined || samePlacement(plan, decision)) &&
			attempts.every(
				(attempt) =>
					attempt !== undefined &&
					samePlacement(attempt, decision) &&
					attempt.catalogOrganization === decision.catalogOrganization,
			);
		running.set(resource, {
			id: providerId,
			...(certain && { placement: decision }),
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

function teardownDefinitions(
	running: ReadonlyMap<string, RunningProvider>,
	approved: ReadonlyMap<string, readonly CatalogEntry[]>,
): ResourceDefinition[] {
	const selected = new Map<string, ResourceDefinition>();
	for (const { id, organization, placement } of running.values()) {
		if (organization === undefined) continue;
		const unsafe = () =>
			new CatalogError(
				"entry-changed",
				`Cannot identify the approved definition used to provision ${id}.`,
			);
		if (
			placement === undefined ||
			[...running.values()].some(
				(other) => other.id === id && other.organization !== organization,
			)
		)
			throw unsafe();
		const definition = (approved.get(organization) ?? [])
			.filter((entry) => entry.kind === "provider" && entry.id === id)
			.flatMap(readableDefinitions)
			.reverse()
			.find(
				(definition) =>
					definition.providerId === id &&
					definition.port === placement.port &&
					definition.productId === placement.productId &&
					(definition.regions.length === 0 ||
						(placement.region !== undefined &&
							definition.regions.includes(placement.region))),
			);
		if (definition === undefined) throw unsafe();
		const prior = selected.get(definition.id);
		if (prior !== undefined && prior.regions[0] !== placement.region)
			throw unsafe();
		selected.set(definition.id, {
			...definition,
			organization,
			regions: placement.region === undefined ? [] : [placement.region],
		});
	}
	return [...selected.values()];
}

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
			const { organizations } = await readOrganizations(store, scope.tenant);
			if (organizations.size === 0) return registry;
			const running = await runningFor(scope);
			if (running === undefined) return registry;
			const approved = new Map<string, CatalogEntry[]>();
			await readCatalogs(store, scope.tenant, (organization, entry) => {
				const versions = approved.get(organization) ?? [];
				if (!versions.some(({ digest }) => digest === entry.digest))
					versions.push(entry);
				approved.set(organization, versions);
			});
			return governRegistry(
				registry,
				teardownDefinitions(running, approved),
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
