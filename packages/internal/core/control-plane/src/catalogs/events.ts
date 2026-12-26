import type { DurableEventStore, EventEnvelope } from "@hobo/core";
import {
	type ParsedCatalog,
	parseCatalog,
	parsePrivateEntryDecided,
	parsePrivateEntryProposed,
	parseSharedEntryDecided,
	parseUnlistedSet,
} from "../_generated/cue/catalogs/parse.js";
import type {
	Catalog,
	CatalogEntry,
	EntryKind,
	PrivateEntryDecided,
	PrivateEntryProposed,
	SharedEntryDecided,
	UnlistedSet,
} from "../_generated/cue/catalogs/types.js";
import { foldTenantStream } from "../organizations/journal.js";
import { verified } from "./entry.js";
import { unreadable } from "./errors.js";

export type CatalogFact =
	| { readonly type: "catalog.UnlistedSet"; readonly data: UnlistedSet }
	| {
			readonly type: "catalog.SharedEntryDecided";
			readonly data: SharedEntryDecided;
	  }
	| {
			readonly type: "catalog.PrivateEntryProposed";
			readonly data: PrivateEntryProposed;
	  }
	| {
			readonly type: "catalog.PrivateEntryDecided";
			readonly data: PrivateEntryDecided;
	  };

export type EntryRef = Readonly<{ kind: EntryKind; id: string }>;

export const names =
	({ kind, id }: EntryRef) =>
	(entry: EntryRef): boolean =>
		entry.kind === kind && entry.id === id;

export function catalogStream(tenant: string): string {
	return `catalogs:${tenant}`;
}

export function parseFact({
	type,
	data,
}: Pick<EventEnvelope, "type" | "data">): CatalogFact {
	switch (type) {
		case "catalog.UnlistedSet":
			return { type, data: parseUnlistedSet(data) };
		case "catalog.SharedEntryDecided":
			return { type, data: parseSharedEntryDecided(data) };
		case "catalog.PrivateEntryProposed":
			return { type, data: parsePrivateEntryProposed(data) };
		case "catalog.PrivateEntryDecided":
			return { type, data: parsePrivateEntryDecided(data) };
		default:
			throw unreadable();
	}
}

export function emptyCatalog(organization: string): ParsedCatalog {
	return parseCatalog({
		organization,
		unlisted: "approved",
		shared: [],
		private: [],
	});
}

type Approval = (organization: string, entry: CatalogEntry) => void;

function changed(
	catalog: Catalog,
	fact: CatalogFact,
	approved?: Approval,
): Catalog {
	switch (fact.type) {
		case "catalog.UnlistedSet":
			return { ...catalog, unlisted: fact.data.unlisted };
		case "catalog.SharedEntryDecided": {
			const { decision } = fact.data;
			const same = names(decision);
			return {
				...catalog,
				shared: [...catalog.shared.filter((held) => !same(held)), decision],
			};
		}
		case "catalog.PrivateEntryProposed": {
			const { entry } = fact.data;
			if (!verified(entry)) throw unreadable();
			const same = names(entry);
			return {
				...catalog,
				private: [
					...catalog.private.filter((held) => !same(held.entry)),
					{ entry, state: "proposed", reason: "" },
				],
			};
		}
		case "catalog.PrivateEntryDecided": {
			const { digest, state, reason } = fact.data;
			const same = names(fact.data);
			const held = catalog.private.find(({ entry }) => same(entry));
			if (held?.entry.digest !== digest) throw unreadable();
			if (state === "approved") approved?.(fact.data.organization, held.entry);
			return {
				...catalog,
				private: catalog.private.map((entry) =>
					entry === held ? { ...held, state, reason } : entry,
				),
			};
		}
	}
}

export function applyFact(catalog: Catalog, fact: CatalogFact): ParsedCatalog {
	return parseCatalog(changed(catalog, fact));
}

export async function readCatalogs(
	store: Pick<DurableEventStore, "read">,
	tenant: string,
	approved?: Approval,
) {
	const folded = new Map<string, Catalog>();
	const expectedSeq = await foldTenantStream(
		store,
		catalogStream(tenant),
		tenant,
		(event) => {
			const fact = parseFact(event);
			const { organization } = fact.data;
			folded.set(
				organization,
				changed(
					folded.get(organization) ?? emptyCatalog(organization),
					fact,
					approved,
				),
			);
		},
		unreadable,
	);
	return { catalogs: folded as ReadonlyMap<string, Catalog>, expectedSeq };
}
