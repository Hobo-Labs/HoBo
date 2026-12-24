import { Inventory, reasons, resourceName } from "./import-inventory.js";
import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonObject,
} from "./json.js";

const resourceGroups = [
	[
		"services",
		"service",
		"web",
		"recreate",
		"Review and redeploy the application at the destination.",
	],
	["volumes", "volume", "volume", "move-separately", reasons.volume],
	["databases", "database", "database", "move-separately", reasons.database],
	[
		"environmentNames",
		"secret",
		"secret-reference",
		"unsupported",
		"Reauthorize this setting privately with the destination owner.",
	],
	[
		"domains",
		"hostname",
		"hostname",
		"adopt",
		"Confirm the DNS owner and keep the source route until cutover.",
	],
	[
		"functions",
		"function",
		"worker",
		"unsupported",
		"Review runtime compatibility and recreate the function manually.",
	],
] as const;

const dependencyId =
	/^(?:service|database|function)\/[a-z0-9][a-z0-9_.-]{0,127}$/iu;

function relations(
	input: JsonObject,
	field: "mounts" | "dependencies",
	target: RegExp,
): [string, string[]][] | undefined {
	const declared = (Object.hasOwn(input, field) ? input[field] : null) ?? {};
	if (!isJsonObject(declared)) return undefined;
	const found: [string, string[]][] = [];
	for (const [owner, value] of Object.entries(declared)) {
		if (!dependencyId.test(owner) || !isJsonArray(value)) return undefined;
		const targets = value.filter(isJsonString);
		if (
			targets.length !== value.length ||
			!targets.every((name) => target.test(name))
		)
			return undefined;
		found.push([owner, targets]);
	}
	return found;
}

export function providerInventory(
	input: JsonObject,
	source: "railway" | "vercel",
): Inventory | undefined {
	if (input.source !== source) return undefined;
	const mounts = relations(input, "mounts", resourceName);
	const dependencies = relations(input, "dependencies", dependencyId);
	if (!mounts || !dependencies) return undefined;
	const mounted = new Set(mounts.flatMap(([, volumes]) => volumes));
	const inventory = new Inventory();
	for (const [field, prefix, kind, disposition, reason] of resourceGroups) {
		const names =
			(Object.hasOwn(input, field) ? input[field] : undefined) ?? [];
		if (!isJsonArray(names) || new Set(names).size !== names.length)
			return undefined;
		if (field === "services" && names.length === 0) return undefined;
		for (const name of names) {
			if (!isJsonString(name) || !resourceName.test(name)) return undefined;
			inventory.record(
				`${prefix}/${name}`,
				kind,
				disposition,
				field === "volumes" && !mounted.has(name)
					? `No service mount is declared for this volume. Confirm which service uses it. ${reason}`
					: reason,
			);
		}
	}
	const requireDeclared = (id: string) => {
		if (!inventory.has(id))
			inventory.record(
				id,
				"service-reference",
				"unsupported",
				"A mount or dependency names this resource, but the export does not list it. Add the resource or remove the reference, then inspect again.",
			);
	};
	for (const [owner, volumes] of mounts) {
		requireDeclared(owner);
		for (const name of volumes) {
			const id = `volume/${name}`;
			if (!inventory.has(id))
				inventory.record(
					id,
					"volume",
					"unsupported",
					"A service mounts this volume, but the export does not list it. Find the volume in the source project and add it to volumes, or remove the mount, then inspect again.",
				);
			inventory.require(owner, id);
		}
	}
	for (const [owner, targets] of dependencies) {
		requireDeclared(owner);
		for (const id of targets) {
			requireDeclared(id);
			inventory.require(owner, id);
		}
	}
	return inventory;
}
