import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { listPackageDirs } from "./workspace-packages.mts";

export const CACHE_DIR = join("node_modules", ".cache", "hobo-build");

export function wrapperDirectory(cache: string): string {
	if (!cache) throw new Error("Expected an isolated build cache");
	const id = createHash("sha256")
		.update(resolve(cache))
		.digest("hex")
		.slice(0, 24);
	return `${CACHE_DIR}-${id}`;
}

export function removeIsolatedWrappers(root: string, cache: string): void {
	const directory = wrapperDirectory(cache);
	for (const pkg of ["", ...listPackageDirs(root)])
		rmSync(join(root, pkg, directory), { recursive: true, force: true });
}
