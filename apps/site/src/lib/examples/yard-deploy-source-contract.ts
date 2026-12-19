import { collectUnique } from "@hobo/core/collect-unique";

export type YardDeploySource = {
	readonly targetId: string;
	readonly sourcePath: string;
	readonly source: string;
	readonly moduleSpecifier: string;
};

export function yardDeployByTarget(
	sources: readonly YardDeploySource[],
): ReadonlyMap<string, YardDeploySource> {
	const collected = collectUnique(
		sources,
		(entry) => entry.targetId,
		(first, second) =>
			first.sourcePath === second.sourcePath &&
			first.source === second.source &&
			first.moduleSpecifier === second.moduleSpecifier,
	);
	if (collected.kind === "conflict")
		throw new Error(
			`Two different deploy sources are registered for Yard ${collected.error.key}`,
		);
	return collected.entries;
}

export type PoolDeploySourceText = {
	readonly pathLabel: string;
	readonly source: string;
};

export function composePoolDeploySource(input: {
	readonly provision: readonly { readonly target: { readonly id: string } }[];
	readonly yards: readonly {
		readonly targetId: string;
		readonly moduleSpecifier?: string;
	}[];
}): PoolDeploySourceText {
	const pathLabel = "examples/try-site/station.deploy.ts";
	const selected = new Set(input.provision.map(({ target }) => target.id));
	if (selected.size === 0) {
		return {
			pathLabel,
			source: "Select a Yard to see its Station declaration.",
		};
	}
	const registered = collectUnique(
		input.yards,
		(yard) => yard.targetId,
		(first, second) => first.moduleSpecifier === second.moduleSpecifier,
	);
	if (registered.kind === "conflict")
		throw new Error(
			`Two different Yard modules are registered for ${registered.error.key}`,
		);
	const modules = new Map(
		[...registered.entries].map(([id, yard]) => [id, yard.moduleSpecifier]),
	);
	const imports: string[] = [];
	const names: string[] = [];
	for (const id of selected) {
		const module = modules.get(id);
		if (!modules.has(id))
			throw new Error(`No Yard module registered for ${id}`);
		if (!module)
			return {
				pathLabel,
				source: `${id} supplies a preview catalog. Select targets with configured deployment modules to generate a Station.`,
			};
		const name = `yard${names.length + 1}`;
		imports.push(`import ${name} from ${JSON.stringify(module)};`);
		names.push(name);
	}
	return {
		pathLabel,
		source: [
			'import { defineStation } from "@hobo/stations/yard";',
			...imports,
			"",
			'export default defineStation("examples", {',
			`  yards: [${names.join(", ")}],`,
			"});",
			"",
		].join("\n"),
	};
}
