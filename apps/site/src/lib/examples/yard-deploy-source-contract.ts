import { collectUnique } from "@hobo/core/collect-unique";

export type YardDeploySource = {
	readonly targetId: string;
	readonly sourcePath: string;
	readonly source: string;
	readonly moduleSpecifier: string;
};

export function yardDeployByTarget(
	sources: readonly YardDeploySource[],
): ReadonlyMap<string, YardDeploySource> {
	const collected = collectUnique(
		sources,
		(entry) => entry.targetId,
		(first, second) =>
			first.sourcePath === second.sourcePath &&
			first.source === second.source &&
			first.moduleSpecifier === second.moduleSpecifier,
	);
	if (collected.kind === "conflict")
		throw new Error(
			`Two different deploy sources are registered for Yard ${collected.error.key}`,
		);
	return collected.entries;
}
