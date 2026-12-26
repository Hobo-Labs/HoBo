import { randomUUID } from "node:crypto";
import {
	cp,
	readFile,
	realpath,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";

import { releases } from "./release.ts";

const pinFile = join("src", "pinned-revision.ts");
const pinnedFiles = [pinFile, "local.compose.json"];
const linkedFiles = ["tsconfig.json", "package.json"];
const localState = ["node_modules", ".hobo", ".assets", ".cache"];

export async function pinnedRevisionOf(folder: string) {
	const text = await readFile(join(folder, pinFile), "utf8").catch(() => "");
	const revision = /^export const pinnedRevision = "([0-9a-f]{40})";$/mu.exec(
		text,
	)?.[1];
	if (!revision) throw new Error(`${folder} is not a Nod Bindle folder.`);
	return revision;
}

async function rewrite(path: string, change: (text: string) => string) {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, change(await readFile(path, "utf8")));
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

export async function pinFolder(folder: string, revision: string) {
	for (const name of pinnedFiles)
		await rewrite(join(folder, name), (text) =>
			releases.reduce(
				(pinned, release) => pinned.replaceAll(release.revision, revision),
				text,
			),
		);
}

export async function copyProject(
	source: string,
	target: string,
	revision: string,
) {
	const staged = join(
		await realpath(dirname(target)),
		`.${basename(target)}.${randomUUID()}`,
	);
	try {
		await cp(source, staged, {
			recursive: true,
			filter: (path) => !localState.includes(relative(source, path)),
		});
		await symlink(
			await realpath(join(source, "node_modules")),
			join(staged, "node_modules"),
		);
		const [from, to] = [await realpath(source), dirname(staged)];
		for (const name of linkedFiles)
			await rewrite(join(staged, name), (text) =>
				text.replaceAll(/(?:\.\.\/)+[^\s"\\]*/gu, (path) =>
					relative(join(to, basename(target)), resolve(from, path)),
				),
			);
		await pinFolder(staged, revision);
		await rename(staged, target);
	} finally {
		await rm(staged, { recursive: true, force: true });
	}
}
