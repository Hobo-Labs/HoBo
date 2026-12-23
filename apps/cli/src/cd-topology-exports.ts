import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import type { ModuleImporter } from "./cd-delivery-module.js";
import { isJsonObject } from "./json.js";

export type TopologyExports = Awaited<ReturnType<ModuleImporter>>;

export async function readTopologyExports(
	file: string,
	options: Readonly<{ cwd: string; importModule: ModuleImporter }>,
): Promise<TopologyExports | undefined> {
	const path = resolve(options.cwd, file);
	if (extname(path) !== ".json") return options.importModule(path);
	const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
	return isJsonObject(parsed) ? parsed : undefined;
}

export function declaredEntries(
	name: string,
	exports: TopologyExports | undefined,
): readonly unknown[] {
	if (!exports) return [];
	const fallback = exports.default;
	return [
		exports,
		...(isJsonObject(fallback) && fallback.kind !== "yard" ? [fallback] : []),
	].flatMap((root) => {
		const entries = root[name];
		if (entries === undefined) return [];
		if (!Array.isArray(entries))
			throw new TypeError(`export ${name} must be an array`);
		return entries;
	});
}
