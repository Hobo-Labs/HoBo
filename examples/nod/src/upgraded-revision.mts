import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { releases } from "./release.ts";

const markerOf = (home: string, project: string) =>
	join(home, "local-containers", `${project}.nod-revision`);

export const forbidOlderRevision = (
	home: string,
	project: string,
	revision: string,
) => writeFile(markerOf(home, project), revision, { mode: 0o600, flush: true });

export async function requireUpgradedRevision(
	home: string,
	project: string,
	revision: string,
) {
	const upgraded = await readFile(markerOf(home, project), "utf8").catch(
		(error) => {
			if (error instanceof Error && "code" in error && error.code === "ENOENT")
				return revision;
			throw error;
		},
	);
	const known = releases.map((release) => release.revision);
	if (
		upgraded !== revision &&
		(!known.includes(upgraded) ||
			known.indexOf(revision) < known.indexOf(upgraded))
	)
		throw new Error(
			`Nod ${upgraded} has changed this project’s database, so Nod ${revision} must not start on it. Use the folder that the upgrade restored, or restore a backup into a new folder.`,
		);
}
