import { realpath, statfs } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

const localFilesystems = new Set([
	0xef53, 0x58465342, 0x9123683e, 0x2fc12fc1, 0xf2f52010, 0xca451a4e,
	0x3153464a, 0x52654973, 0x01021994, 0x4d44, 0x2011bab0, 0x7366746e,
	0x5346544e, 0x482b, 0x9660, 0x15013346, 0x73717368, 0xe0f5e1e2,
]);
const storeDirectories = ["", "tmp", "blobs", "blobs/sha256", "journal"];

const filesystemOf = async (path: string) => (await statfs(path)).type;

export async function nearestExisting(path: string): Promise<string> {
	return realpath(path).catch((error) => {
		if (error.code !== "ENOENT" || dirname(path) === path) throw error;
		return nearestExisting(dirname(path));
	});
}

export async function storeLocation(
	{
		home,
		store,
		external = false,
	}: {
		home?: string | undefined;
		store?: string | undefined;
		external?: boolean | undefined;
	},
	typeOf = filesystemOf,
) {
	if (store !== undefined && !isAbsolute(store))
		throw new Error("Give --store as an absolute path.");
	if (store === undefined && (!home || !isAbsolute(home)))
		throw new Error(
			"Give --home <absolute HoBo home>, or --store <absolute path>.",
		);
	const root = store ?? join(home ?? "", "retained", "nod");
	if (external) return root;
	for (const directory of storeDirectories) {
		const path = await nearestExisting(join(root, directory));
		if (!localFilesystems.has(await typeOf(path)))
			throw new Error(
				`HoBo could not confirm that ${path} is on a disk attached to this machine. Retained bundles stay on your own hardware unless you choose otherwise. Use a local path, or add --external-store to choose this storage.`,
			);
	}
	return root;
}
