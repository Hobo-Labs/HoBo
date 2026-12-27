import { SetOrigin, type SetRecord } from "../_generated/cd_pb.js";
import { msOf } from "./journal.js";
import type { PromotionView } from "./state.js";

export function copiesOf(
	all: readonly PromotionView[],
): ReadonlyMap<string, string> {
	const copies = new Map<string, string>();
	for (const view of all)
		for (const [setId, fromSetId] of view.copies) copies.set(setId, fromSetId);
	return copies;
}

export function setAt(
	oldestFirst: readonly SetRecord[],
	earliestSetId: string,
	atMs: number,
): string {
	const earliest = oldestFirst.findIndex(
		({ setId }) => setId === earliestSetId,
	);
	const last = oldestFirst
		.slice(earliest + 1)
		.filter(({ createdAt }) => (msOf(createdAt) ?? 0) <= atMs)
		.at(-1);
	return last?.setId ?? earliestSetId;
}

export function followersOf(
	oldestFirst: readonly SetRecord[],
	sinceSetId: string,
	carriers: ReadonlySet<string>,
	copies: ReadonlyMap<string, string>,
) {
	type Follows = Readonly<{ surely: boolean; maybe: boolean }>;
	const none: Follows = { surely: false, maybe: false };
	const sets = new Map<string, Follows>();
	const equals = new Map<string, Follows>();
	let previous = none;
	let since = false;
	for (const { setId, origin, buildId, planHash } of oldestFirst) {
		const content = `${buildId} ${planHash}`;
		const equal = equals.get(content);
		const own = setId === sinceSetId || carriers.has(setId);
		let from = since ? previous : none;
		if (origin === SetOrigin.ROLLBACK)
			from = sets.get(copies.get(setId) ?? "") ??
				equal ?? { surely: false, maybe: true };
		previous = { surely: own || from.surely, maybe: own || from.maybe };
		since ||= setId === sinceSetId;
		sets.set(setId, previous);
		equals.set(content, {
			surely: previous.surely && equal?.surely !== false,
			maybe: previous.maybe || equal?.maybe === true,
		});
	}
	return {
		surely: (setId: string) => sets.get(setId)?.surely === true,
		maybe: (setId: string) => sets.get(setId)?.maybe === true,
	};
}
