import type {
	Catalog,
	PrivateEntry,
} from "../_generated/cue/catalogs/types.js";
import { refusalText, sharedStanding } from "./standing.js";

export type SuppliedProvider = Readonly<{ id: string; organization?: string }>;

export type DecisionId = (provider: string) => string;

export const ownDecision: DecisionId = (provider) => provider;

export type Governor = Readonly<{ id: string; name: string; catalog: Catalog }>;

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
	shared: ReadonlySet<string>,
	own: readonly OwnEntry[],
	decisionId: DecisionId,
) {
	return (supplied: SuppliedProvider, inUse: boolean): string | undefined => {
		if (supplied.organization === undefined && shared.has(supplied.id)) {
			for (const { name, catalog } of governors) {
				const refused = refusalText(
					name,
					supplied.id,
					sharedStanding(catalog, {
						kind: "provider",
						id: decisionId(supplied.id),
					}),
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
}
