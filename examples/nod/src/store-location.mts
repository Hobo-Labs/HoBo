import { realpath, statfs } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

const localFilesystems = new Set([
	0xef53, 0x58465342, 0x9123683e, 0x2fc12fc1, 0xf2f52010, 0xca451a4e,
	0x01021994, 0x794c7630, 0x4d44, 0x2011bab0, 0x7366746e,
]);

const filesystemOf = async (path: string) => (await statfs(path)).type;

async function nearestExisting(path: string): Promise<string> {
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
	for (const path of [root, join(root, "blobs"), join(root, "journal")])
		if (!localFilesystems.has(await typeOf(await nearestExisting(path))))
			throw new Error(
				`${root} is not on a disk attached to this machine. Retained bundles stay on your own hardware unless you choose otherwise. Use a local path, or add --external-store to choose this storage.`,
			);
	return root;
}
