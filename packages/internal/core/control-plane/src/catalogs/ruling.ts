import type { DurableEventStore } from "@hobo/core";
import type {
	Catalog,
	CatalogEntry,
	PrivateEntry,
} from "../_generated/cue/catalogs/types.js";
import type { CapabilityReview } from "../capability-review/history.js";
import { readCapabilityReviews } from "../capability-review/journal.js";
import {
	decisionRefusal,
	reviewRefusal,
} from "../capability-review/standing.js";
import type { OfferedProviders } from "../registry/catalog.js";
import { entryVersion } from "./entry.js";
import { refusalText, sharedStanding } from "./standing.js";

export type SuppliedProvider = Readonly<{ id: string; organization?: string }>;

export type DecisionId = (provider: string) => string;

export const ownDecision: DecisionId = (provider) => provider;

export type Governor = Readonly<{
	id: string;
	name: string;
	catalog: Catalog;
	reviews: ReadonlyMap<string, CapabilityReview>;
}>;

export async function governorOf(
	store: Pick<DurableEventStore, "read">,
	tenant: string,
	{ id, name }: Readonly<{ id: string; name: string }>,
	catalog: Catalog,
): Promise<Governor> {
	const { reviews } = await readCapabilityReviews(store, tenant, id);
	return { id, name, catalog, reviews };
}

export function ownEntryRefusal(
	{ name, reviews }: Governor,
	entry: CatalogEntry,
): string | undefined {
	const version = entryVersion(entry);
	return version === undefined
		? undefined
		: decisionRefusal(name, entry.id, version, reviews.get(entry.id));
}

export type OwnEntry = PrivateEntry &
	Readonly<{ name: string; organization: string }>;

export const sameSupply = (
	left: SuppliedProvider | undefined,
	right: SuppliedProvider,
): boolean => left?.id === right.id && left.organization === right.organization;

export const ownEntries = (
	governors: readonly Governor[],
	installed: ReadonlySet<string>,
	suppliers: ReadonlySet<string> = new Set(),
): OwnEntry[] =>
	governors.flatMap(({ id, name, catalog }) =>
		catalog.private
			.filter(
				({ entry }) =>
					entry.kind === "provider" &&
					(!installed.has(entry.id) || suppliers.has(`${id}/${entry.id}`)),
			)
			.map((entry) => ({ ...entry, name, organization: id })),
	);

export function rulingOf(
	governors: readonly Governor[],
	shared: OfferedProviders,
	own: readonly OwnEntry[],
	decisionId: DecisionId,
) {
	return (supplied: SuppliedProvider, inUse: boolean): string | undefined => {
		if (supplied.organization === undefined && shared.has(supplied.id)) {
			const version = shared.get(supplied.id);
			for (const { name, catalog, reviews } of governors) {
				const refused =
					refusalText(
						name,
						supplied.id,
						sharedStanding(catalog, {
							kind: "provider",
							id: decisionId(supplied.id),
						}),
						inUse,
					) ??
					reviewRefusal(name, supplied.id, version, reviews.get(supplied.id));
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
		if (mine === undefined)
			return `${supplied.id} is not available to this project.`;
		const { name, entry, organization } = mine;
		const refused = refusalText(
			name,
			entry.title,
			{ ...mine, decided: true },
			inUse,
		);
		if (refused !== undefined) return refused;
		const governor = governors.find(({ id }) => id === organization);
		return governor && ownEntryRefusal(governor, entry);
	};
}
