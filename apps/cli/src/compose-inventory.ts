import {
	Inventory,
	type InventoryEntry,
	reasons,
	resourceName,
} from "./import-inventory.js";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "./json.js";

const databaseImages = new Set([
	"postgres",
	"mysql",
	"mariadb",
	"mongodb",
	"mongo",
	"redis",
]);
const declarations = {
	volumes: ["volume", "volume", "move-separately", reasons.volume],
	secrets: ["secret", "secret-reference", "adopt", reasons.secret],
	configs: ["config", "config", "recreate", reasons.config],
	networks: ["network", "network", "recreate", reasons.network],
} as const;
type DeclarationField = keyof typeof declarations;
const declarationFields = [
	"volumes",
	"secrets",
	"configs",
	"networks",
] as const;

function strings(value: JsonValue | undefined): string[] {
	return Array.isArray(value)
		? value.flatMap((item) => (isJsonString(item) ? [item] : []))
		: [];
}

function pairs(value: JsonValue | undefined): [string, JsonValue][] {
	if (isJsonObject(value)) return Object.entries(value);
	if (!Array.isArray(value)) return [];
	return strings(value).map((item) => {
		const split = item.indexOf("=");
		return split < 0
			? [item, null]
			: [item.slice(0, split), item.slice(split + 1)];
	});
}

function serviceKind(service: JsonObject) {
	if (pairs(service.labels).some(([name]) => name === "hobo.schedule"))
		return "scheduled-job";
	if (routedHosts(service).length > 0) return "web";
	const image = isJsonString(service.image) ? service.image : "";
	const name = image.split("/").at(-1)?.split(/[:@]/u)[0] ?? "";
	if (databaseImages.has(name)) return "database";
	return Array.isArray(service.ports) && service.ports.length > 0
		? "web"
		: "worker";
}

function references(service: JsonObject, field: DeclarationField): JsonValue[] {
	const value = Object.hasOwn(service, field) ? service[field] : undefined;
	if (field === "networks" && isJsonObject(value)) return Object.keys(value);
	if (!Array.isArray(value)) return [];
	if (field === "volumes")
		return value.flatMap((mount) =>
			isJsonObject(mount) &&
			mount.type === "volume" &&
			isJsonString(mount.source) &&
			resourceName.test(mount.source)
				? [mount.source]
				: [],
		);
	return value.map((item) =>
		isJsonObject(item) ? (item.source ?? null) : item,
	);
}

function namespaces(service: JsonObject): string[] {
	return [service.network_mode, service.ipc, service.pid].flatMap((mode) =>
		isJsonString(mode) ? [mode] : [],
	);
}

function requiredServices(service: JsonObject): string[] {
	const dependencies = isJsonObject(service.depends_on)
		? Object.entries(service.depends_on)
				.filter(
					([, options]) => !isJsonObject(options) || options.required !== false,
				)
				.map(([name]) => name)
		: strings(service.depends_on);
	const shared = namespaces(service)
		.filter((mode) => mode.startsWith("service:"))
		.map((mode) => mode.slice("service:".length));
	const linked = [
		...strings(service.links),
		...strings(service.volumes_from).filter(
			(name) => !name.startsWith("container:"),
		),
	].map((name) => name.split(":")[0] ?? "");
	return [...dependencies, ...shared, ...linked];
}

function sharesOutsideContainer(service: JsonObject): boolean {
	return (
		strings(service.external_links).length > 0 ||
		[...namespaces(service), ...strings(service.volumes_from)].some((value) =>
			value.startsWith("container:"),
		)
	);
}

function routedHosts(service: JsonObject): string[] {
	return pairs(service.labels).flatMap(([name, rule]) =>
		/^traefik\.(?:http|tcp)\.routers\..+\.rule$/iu.test(name) &&
		isJsonString(rule)
			? [...rule.matchAll(/\bHost(?:SNI)?\(([^)]*)\)/gu)].flatMap(
					([, hosts = ""]) =>
						[...hosts.matchAll(/[`"]([^`"]+)[`"]/gu)].map(
							([, host = ""]) => host,
						),
				)
			: [],
	);
}

function hostnames(service: JsonObject): string[] {
	const own = isJsonString(service.hostname) ? [service.hostname] : [];
	return [...own, ...routedHosts(service)]
		.filter((name) => resourceName.test(name))
		.map((name) => name.toLowerCase());
}

function unresolvedVariables(input: JsonObject): Set<string> {
	const names = new Set<string>();
	const pending: JsonValue[] = [input];
	while (pending.length > 0) {
		const value = pending.pop();
		if (isJsonString(value))
			for (const [, braced, operator, bare] of value.matchAll(
				/\$(?:\$|\{([a-z_][a-z0-9_]*)(:?[-+?])?|([a-z_][a-z0-9_]*))/giu,
			)) {
				const name = braced ?? bare;
				if (name && !/[-+]$/u.test(operator ?? "")) names.add(name);
			}
		else if (Array.isArray(value)) for (const item of value) pending.push(item);
		else if (isJsonObject(value))
			for (const item of Object.values(value)) pending.push(item);
	}
	return names;
}

function inheritedVariables(service: JsonObject): string[] {
	const build = isJsonObject(service.build) ? service.build : {};
	return [...pairs(service.environment), ...pairs(build.args)]
		.filter(([, value]) => value === null)
		.map(([name]) => name);
}

export function composeInventory(
	input: JsonObject,
): InventoryEntry[] | undefined {
	const { services } = input;
	if (!isJsonObject(services) || Object.keys(services).length === 0)
		return undefined;
	const inventory = new Inventory();
	const declared = new Map<DeclarationField, JsonObject>();
	const recordReference = (field: DeclarationField, name: string) => {
		const [prefix, kind, disposition, reason] = declarations[field];
		const source = declared.get(field) ?? {};
		const declaration = Object.hasOwn(source, name) ? source[name] : undefined;
		const implicit = field === "networks" && name === "default";
		const missing = declaration === undefined && !implicit;
		const external =
			isJsonObject(declaration) &&
			declaration.external !== undefined &&
			declaration.external !== false;
		inventory.record(
			`${prefix}/${name}`,
			kind,
			missing || external ? "unsupported" : disposition,
			missing
				? `Declare this ${prefix} under ${field} in the Compose file or remove every reference to it, then export and inspect again.`
				: external
					? `This ${prefix} is managed outside the Compose project. Confirm its owner and choose a destination replacement before apply.`
					: reason,
		);
	};
	const variables = unresolvedVariables(input);
	for (const field of declarationFields) {
		const value = (Object.hasOwn(input, field) ? input[field] : null) ?? {};
		if (!isJsonObject(value)) return undefined;
		declared.set(field, value);
		for (const [name, declaration] of Object.entries(value)) {
			if (!resourceName.test(name)) return undefined;
			recordReference(field, name);
			if (
				field === "configs" &&
				isJsonObject(declaration) &&
				isJsonString(declaration.environment)
			)
				variables.add(declaration.environment);
		}
	}
	for (const [name, service] of Object.entries(services)) {
		if (!resourceName.test(name) || !isJsonObject(service)) return undefined;
		const kind = serviceKind(service);
		const mounts = Array.isArray(service.volumes) ? service.volumes : [];
		const unsupported =
			service.privileged === true ||
			service.network_mode === "host" ||
			sharesOutsideContainer(service) ||
			mounts.some(
				(mount) =>
					!isJsonObject(mount) ||
					mount.type === "bind" ||
					(mount.type === "volume" &&
						(!isJsonString(mount.source) ||
							!Object.hasOwn(declared.get("volumes") ?? {}, mount.source))),
			);
		inventory.record(
			`service/${name}`,
			kind,
			unsupported
				? "unsupported"
				: kind === "database"
					? "move-separately"
					: "recreate",
			unsupported
				? "Remove privileged mode, host networking, bind mounts, undeclared volumes and links to outside containers, or review this service manually before apply."
				: kind === "database"
					? reasons.database
					: kind === "scheduled-job"
						? reasons.schedule
						: reasons.service,
		);
		for (const field of declarationFields)
			for (const reference of references(service, field)) {
				if (!isJsonString(reference) || !resourceName.test(reference))
					return undefined;
				recordReference(field, reference);
			}
		for (const required of requiredServices(service)) {
			if (!resourceName.test(required)) return undefined;
			if (!Object.hasOwn(services, required))
				inventory.record(
					`service/${required}`,
					"service-reference",
					"unsupported",
					"Another service depends on this one, but the export does not declare it. Add the service or remove the dependency, then export and inspect again.",
				);
		}
		for (const hostname of hostnames(service))
			inventory.record(
				`hostname/${hostname}`,
				"hostname",
				"adopt",
				reasons.hostname,
			);
		for (const variable of inheritedVariables(service)) variables.add(variable);
	}
	for (const name of variables) {
		if (!/^[a-z0-9_][a-z0-9_.-]*$/iu.test(name)) {
			inventory.record(
				"manifest/environment",
				"manifest",
				"unsupported",
				"An environment entry without a value has a name that cannot be shown. Write each entry as NAME=value or as a plain variable name, then export and inspect again.",
			);
			continue;
		}
		inventory.record(
			`variable/${name}`,
			"variable-reference",
			"unsupported",
			"The export has no value for this variable. Declare it as a secret or give it a default that is not private, then export and inspect again.",
		);
	}
	return inventory.entries();
}
