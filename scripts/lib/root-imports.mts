import { posix } from "node:path";

export type RootImports = ReadonlyMap<string, string>;

export function readRootImports(manifest: string | undefined): RootImports {
	const declared: Readonly<{ imports?: Readonly<Record<string, string>> }> =
		JSON.parse(manifest ?? "{}");
	const targets = new Map<string, string>();
	for (const [specifier, target] of Object.entries(declared.imports ?? {}))
		targets.set(specifier, posix.normalize(target));
	return targets;
}

export function relativeSpecifier(
	imports: RootImports,
	from: string,
	specifier: string,
): string {
	const target = imports.get(specifier);
	if (target === undefined) return specifier;
	const path = posix.relative(posix.dirname(from), target);
	return path.startsWith(".") ? path : `./${path}`;
}
