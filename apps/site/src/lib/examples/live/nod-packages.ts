import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Pinned } from "../browser/nod/guest.js";

type PublishedPackages = Readonly<Record<string, Pinned>>;

const packageName = /^[a-z]+-[0-9a-f]{16}\.tgz$/;
const listName = "packages.json";
const publishedBlobs = "https://api.github.com/repos/Hobo-Labs/HoBo/git/blobs/";

const digest = (algorithm: "sha1" | "sha256", ...bytes: Uint8Array[]) => {
	const hash = createHash(algorithm);
	for (const part of bytes) hash.update(part);
	return hash.digest("hex");
};

export function isNodPackage(file: string) {
	return basename(dirname(file)) === "nod" && packageName.test(basename(file));
}

export function listNodPackages(files: readonly string[]) {
	const packages: PublishedPackages = Object.fromEntries(
		files.map((file) => {
			const bytes = readFileSync(file);
			const blob = digest("sha1", Buffer.from(`blob ${bytes.length}\0`), bytes);
			return [
				basename(file),
				{ url: publishedBlobs + blob, sha256: digest("sha256", bytes) },
			];
		}),
	);
	return { name: listName, contents: `${JSON.stringify(packages)}\n` };
}

export function nodPackageRestorer(
	directory: string,
	fetchPackage: typeof fetch = fetch,
) {
	const restoring = new Map<string, Promise<void>>();

	async function restore(file: string) {
		const packages: PublishedPackages = JSON.parse(
			readFileSync(join(directory, listName), "utf8"),
		);
		const name = basename(file);
		const listed = new Map(Object.entries(packages)).get(name);
		if (!listed) return;
		const response = await fetchPackage(listed.url, {
			headers: { accept: "application/vnd.github.raw+json" },
		});
		if (!response.ok) throw new Error(`Could not download ${name}`);
		const bytes = new Uint8Array(await response.arrayBuffer());
		if (digest("sha256", bytes) !== listed.sha256)
			throw new Error(`Could not verify ${name}`);
		writeFileSync(file, bytes);
	}

	return async (file: string) => {
		if (
			dirname(file) !== directory ||
			!packageName.test(basename(file)) ||
			existsSync(file) ||
			!existsSync(join(directory, listName))
		)
			return;
		const pending =
			restoring.get(file) ??
			restore(file).finally(() => {
				restoring.delete(file);
			});
		restoring.set(file, pending);
		await pending;
	};
}
