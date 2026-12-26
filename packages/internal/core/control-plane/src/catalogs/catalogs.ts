import type { DurableEventStore } from "@hobo/core";
import { isOptimisticConflict } from "@hobo/core/eventstore";
import {
	parseDecidedState,
	parsePrivateState,
	parseReason,
	parseUnlistedState,
} from "../_generated/cue/catalogs/parse.js";
import type {
	Catalog,
	EntryKind,
	UnlistedState,
} from "../_generated/cue/catalogs/types.js";
import { parsePrincipal } from "../_generated/cue/organizations/parse.js";
import { organizationPermits } from "../organizations/access.js";
import { OrganizationError } from "../organizations/errors.js";
import type {
	OrganizationMember,
	OrganizationPermission,
	ParsedOrganization,
} from "../organizations/index.js";
import { authorized, readOrganizations } from "../organizations/journal.js";
import {
	installedProviders,
	type PlannerRegistry,
} from "../registry/catalog.js";
import {
	appEntry,
	providerEntry,
	readableDefinitions,
	requireNewerVersion,
} from "./entry.js";
import { CatalogError } from "./errors.js";
import {
	applyFact,
	type CatalogFact,
	catalogStream,
	emptyCatalog,
	names,
	parseFact,
	readCatalogs,
} from "./events.js";
import {
	type DecisionId,
	ownDecision,
	ownEntries,
	rulingOf,
} from "./ruling.js";
import { type EntryStanding, sharedStanding } from "./standing.js";

export type ListedEntry = EntryStanding &
	Readonly<{
		source: "shared" | "private";
		kind: EntryKind;
		id: string;
		title: string;
		summary: string;
		provides: readonly string[];
		digest?: string;
		content?: string;
	}>;

export type OrganizationCatalog = Readonly<{
	organization: ParsedOrganization;
	unlisted: UnlistedState;
	entries: readonly ListedEntry[];
}>;

export type ProviderRuling =
	| Readonly<{ ruling: "allowed"; decided: boolean }>
	| Readonly<{ ruling: "refused"; reason: string }>
	| Readonly<{ ruling: "unknown" }>;

export interface Catalogs {
	get(organization: string): Promise<OrganizationCatalog>;
	rule(organization: string, provider: string): Promise<ProviderRuling>;
	setUnlisted(organization: string, state: string): Promise<void>;
	decideShared(
		organization: string,
		provider: string,
		state: string,
		reason: string,
	): Promise<void>;
	propose(
		organization: string,
		content: string,
		kind?: EntryKind,
	): Promise<string>;
	decidePrivate(
		organization: string,
		id: string,
		digest: string,
		state: string,
		reason: string,
		kind?: EntryKind,
	): Promise<void>;
}

const COMMIT_ATTEMPTS = 32;

export function openCatalogs({
	store,
	member,
	registry,
	decisionId = ownDecision,
}: {
	readonly store: Pick<DurableEventStore, "append" | "read">;
	readonly member: OrganizationMember;
	readonly registry: PlannerRegistry;
	readonly decisionId?: DecisionId;
}): Catalogs {
	const { tenant } = member;
	const principal = parsePrincipal(member.principal);

	const permitted = async (
		organization: string,
		permission: OrganizationPermission,
	) =>
		authorized(
			(await readOrganizations(store, tenant)).organizations,
			principal,
			organization,
			permission,
		);

	async function change(
		organization: string,
		permission: OrganizationPermission,
		decide: (
			catalog: Catalog,
			held: ParsedOrganization,
		) => CatalogFact | undefined,
	): Promise<void> {
		for (let attempt = 1; ; attempt += 1) {
			const held = await permitted(organization, permission);
			const { catalogs, expectedSeq } = await readCatalogs(store, tenant);
			const catalog = catalogs.get(organization) ?? emptyCatalog(organization);
			const decided = decide(catalog, held);
			if (decided === undefined) return;
			const fact = parseFact(decided);
			applyFact(catalog, fact);
			try {
				await store.append(catalogStream(tenant), [fact], {
					expectedSeq,
					tenant,
					actor: { kind: "user", id: principal },
				});
				return;
			} catch (error) {
				if (!(error instanceof Error) || !isOptimisticConflict(error))
					throw error;
				if (attempt === COMMIT_ATTEMPTS)
					throw new CatalogError(
						"busy",
						"too many changes at once, so nothing was saved",
					);
			}
		}
	}

	async function sharedProviders(): Promise<ReadonlyMap<string, string[]>> {
		await registry.refresh?.();
		const definitions = registry.definitions();
		const provides = new Map<string, Set<string>>();
		for (const provider of registry.providers()) {
			const id = decisionId(provider);
			const ports = provides.get(id) ?? new Set<string>();
			for (const { providerId, port } of definitions)
				if (providerId === provider) ports.add(port);
			provides.set(id, ports);
		}
		return new Map([...provides].map(([id, ports]) => [id, [...ports].sort()]));
	}

	async function refuseInstalled(id: string): Promise<void> {
		await registry.refresh?.();
		const installed = installedProviders(registry);
		if (
			installed.has(id) ||
			[...installed].some((provider) => decisionId(provider) === id)
		)
			throw new CatalogError(
				"id-taken",
				"an installed provider already has that ID",
			);
	}

	return {
		async get(id) {
			const organization = await permitted(id, "read");
			const { catalogs } = await readCatalogs(store, tenant);
			const catalog = catalogs.get(id) ?? emptyCatalog(id);
			const shared = [...(await sharedProviders())].map(
				([provider, provides]): ListedEntry => ({
					...sharedStanding(catalog, { kind: "provider", id: provider }),
					source: "shared",
					kind: "provider",
					id: provider,
					title: provider,
					summary: "",
					provides,
				}),
			);
			const own = catalog.private.map(
				({ entry, state, reason }): ListedEntry => ({
					...entry,
					source: "private",
					state,
					reason,
					decided: state !== "proposed",
					provides: readableDefinitions(entry).map(({ port }) => port),
				}),
			);
			return {
				organization,
				unlisted: catalog.unlisted,
				entries: [...shared, ...own],
			};
		},
		async rule(id, provider) {
			const { name } = await permitted(id, "read");
			const { catalogs } = await readCatalogs(store, tenant);
			const catalog = catalogs.get(id) ?? emptyCatalog(id);
			await registry.refresh?.();
			const governors = [{ id, name, catalog }];
			const shared = new Set(registry.providers());
			const own = ownEntries(governors, installedProviders(registry)).filter(
				({ entry }) => readableDefinitions(entry).length > 0,
			);
			const offered = shared.has(provider);
			if (!offered && !own.some(({ entry }) => entry.id === provider))
				return { ruling: "unknown" };
			const reason = rulingOf(
				governors,
				shared,
				own,
				decisionId,
			)({ id: provider, ...(!offered && { organization: id }) }, false);
			if (reason !== undefined) return { ruling: "refused", reason };
			const { decided } = offered
				? sharedStanding(catalog, {
						kind: "provider",
						id: decisionId(provider),
					})
				: { decided: true };
			return { ruling: "allowed", decided };
		},
		setUnlisted(organization, state) {
			const unlisted = parseUnlistedState(state);
			return change(organization, "administer", (held) =>
				held.unlisted === unlisted
					? undefined
					: { type: "catalog.UnlistedSet", data: { organization, unlisted } },
			);
		},
		async decideShared(organization, provider, state, reason) {
			const id = decisionId(provider);
			const decision = {
				kind: "provider",
				id,
				state: parseDecidedState(state),
				reason: parseReason(reason),
			} as const;
			await permitted(organization, "administer");
			if (!(await sharedProviders()).has(id))
				throw new CatalogError("entry-not-found", "catalog entry not found");
			await change(organization, "administer", ({ shared }) => {
				const held = shared.find(names(decision));
				return held?.state === decision.state && held.reason === decision.reason
					? undefined
					: {
							type: "catalog.SharedEntryDecided",
							data: { organization, decision },
						};
			});
		},
		async propose(organization, content, kind = "provider") {
			await permitted(organization, "configure");
			const entry =
				kind === "template" ? appEntry(content) : providerEntry(content);
			if (kind === "provider") await refuseInstalled(entry.id);
			await change(organization, "configure", (catalog, held) => {
				const own = catalog.private.find((other) => names(entry)(other.entry));
				if (own?.entry.digest === entry.digest) return undefined;
				if (
					own !== undefined &&
					own.state !== "proposed" &&
					!organizationPermits(held, principal, "administer")
				)
					throw new OrganizationError(
						"forbidden",
						"only an owner can replace an entry that was already decided",
					);
				if (own !== undefined) requireNewerVersion(own.entry, entry);
				return {
					type: "catalog.PrivateEntryProposed",
					data: { organization, entry },
				};
			});
			return entry.id;
		},
		async decidePrivate(
			organization,
			id,
			digest,
			state,
			reason,
			kind = "provider",
		) {
			const decided = {
				kind,
				id,
				digest,
				state: parsePrivateState(state),
				reason: parseReason(reason),
			} as const;
			await change(organization, "administer", (held) => {
				const own = held.private.find(({ entry }) => names(decided)(entry));
				if (own === undefined)
					throw new CatalogError("entry-not-found", "catalog entry not found");
				if (own.entry.digest !== digest)
					throw new CatalogError(
						"entry-changed",
						"the entry changed after it was shown",
					);
				return own.state === decided.state && own.reason === decided.reason
					? undefined
					: {
							type: "catalog.PrivateEntryDecided",
							data: { organization, ...decided },
						};
			});
		},
	};
}
