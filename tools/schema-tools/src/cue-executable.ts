import { constants, rmSync } from "node:fs";
import { copyFile, link, mkdtemp, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

async function publish(out: string, cached: string) {
	const publication = join(dirname(out), "publication");
	try {
		await link(out, publication);
		await rename(publication, cached);
	} catch {
		return;
	}
}

export async function buildPrivateExecutable<T>(
	cached: string,
	build: (out: string) => Promise<T>,
): Promise<string> {
	const directory = await mkdtemp(join(dirname(cached), ".private-"));
	const out = join(directory, basename(cached));
	try {
		try {
			await copyFile(cached, out, constants.COPYFILE_FICLONE);
		} catch {
			await rm(out, { force: true });
		}
		await build(out);
		await publish(out, cached);
	} catch (error) {
		await rm(directory, { recursive: true, force: true });
		throw error;
	}
	process.once("exit", () => {
		try {
			rmSync(directory, { recursive: true, force: true });
		} catch {
			return;
		}
	});
	return out;
}
