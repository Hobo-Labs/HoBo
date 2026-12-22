import { posix } from "node:path";

export type RelativeImportTarget = Readonly<{
	path: string;
	insideRepository: boolean;
}>;

export function relativeImportTarget(
	file: string,
	specifier: string,
): RelativeImportTarget | undefined {
	if (!specifier.startsWith(".")) return undefined;
	const path = posix.normalize(posix.join(posix.dirname(file), specifier));
	return { path, insideRepository: path !== ".." && !path.startsWith("../") };
}

export function packageOwnerLookup<T>(
	byDir: ReadonlyMap<string, T>,
): (path: string) => T | undefined {
	const owners = new Map<string, T | undefined>();
	return (path) => {
		if (owners.has(path)) return owners.get(path);
		let owner: T | undefined;
		for (let dir = path; dir !== "." && dir !== "/"; dir = posix.dirname(dir)) {
			owner = byDir.get(dir);
			if (owner) break;
		}
		owners.set(path, owner);
		return owner;
	};
}
