import type { Catalog, EntryState } from "../_generated/cue/catalogs/types.js";
import { type EntryRef, names } from "./events.js";

export type EntryStanding = Readonly<{
	state: EntryState;
	reason: string;
	decided: boolean;
}>;

export function sharedStanding(
	{ shared, unlisted, private: own }: Catalog,
	entry: EntryRef,
): EntryStanding {
	const same = names(entry);
	const held = shared.find(same);
	if (held !== undefined)
		return { state: held.state, reason: held.reason, decided: true };
	return own.some((other) => same(other.entry))
		? {
				state: "blocked",
				reason: "the organization has its own entry with this ID",
				decided: false,
			}
		: { state: unlisted, reason: "", decided: false };
}

export function refusalText(
	organization: string,
	title: string,
	{ state, reason, decided }: EntryStanding,
	inUse: boolean,
): string | undefined {
	const because = reason === "" ? "." : `: ${reason.replace(/[.!?]$/u, "")}.`;
	switch (state) {
		case "approved":
			return undefined;
		case "deprecated":
			return inUse
				? undefined
				: `${organization} allows ${title} only where it is already in use${because}`;
		case "blocked":
			return decided || reason !== ""
				? `${organization} does not allow ${title}${because}`
				: `${organization} has not approved ${title}, and its catalog allows only approved entries.`;
		case "proposed":
			return `${organization} has not approved ${title} yet.`;
		case "retired":
			return `${organization} has retired ${title}${because}`;
	}
}
