import type { ConflictFile } from "../../src/resolver.js";

export const region = (ours: string, theirs: string) =>
	`<<<<<<< ours\n${ours}||||||| base\nold\n=======\n${theirs}>>>>>>> theirs\n`;
export const file = (
	path: string,
	merged: string,
	extra: Partial<ConflictFile> = {},
) =>
	({
		path,
		kind: "content",
		merged,
		markerSize: 7,
		bytes: merged.length,
		...extra,
	}) satisfies ConflictFile;
export const conflicted = file(
	"src/a.ts",
	`head\n${region("ours 1\n", "theirs 1\n")}middle\n${region("ours 2\n", "theirs 2\n")}tail\n`,
);
