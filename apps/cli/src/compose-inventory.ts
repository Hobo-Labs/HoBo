import {
	type ComposePlatform,
	generatedVariableReason,
	hasCoolifyVariables,
	hostFileReason,
	hostFolderReason,
	hostPathReason,
	isInjectedVariable,
	isServiceAddress,
	keepsPlatformFiles,
	labelPlatform,
	mountPlatform,
	networkPlatform,
	networkReason,
	possibleCoolifyVariableReason,
	readsHostPath,
	sharedVariableReason,
	sharedVariables,
	unresolvedTemplateReason,
	unsupportedLabelReason,
	writesHostPath,
} from "./compose-platforms.js";
import {
	Inventory,
	isDatabaseImage,
	reasons,
	resourceName,
} from "./import-inventory.js";
import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonValue,
} from "./json.js";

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

function labels(service: JsonObject): [string, JsonValue][] {
	const deploy = isJsonObject(service.deploy) ? service.deploy : {};
	return [...pairs(service.labels), ...pairs(deploy.labels)];
}

function serviceKind(service: JsonObject) {
	if (labels(service).some(([name]) => name === "hobo.schedule"))
		return "scheduled-job";
	if (isJsonString(service.image) && isDatabaseImage(service.image))
		return "database";
	return routedHosts(service).length > 0 ||
		(Array.isArray(service.ports) && service.ports.length > 0)
		? "web"
		: "worker";
}

function writesVolume(
	name: string,
	services: JsonObject,
	seen = new Set<string>(),
): boolean {
	const service = Object.hasOwn(services, name) ? services[name] : undefined;
	if (!isJsonObject(service) || seen.has(name)) return false;
	seen.add(name);
	const mounts = Array.isArray(service.volumes) ? service.volumes : [];
	return (
		mounts.some(
			(mount) =>
				isJsonObject(mount) &&
				mount.type === "volume" &&
				mount.read_only !== true,
		) ||
		strings(service.volumes_from).some((source) => {
			const [from = "", mode] = source.split(":");
			return mode !== "ro" && writesVolume(from, services, seen);
		})
	);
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

interface ServiceDependency {
	readonly name: string;
	readonly optional: boolean;
}

function serviceDependencies(service: JsonObject): ServiceDependency[] {
	const dependencies = isJsonObject(service.depends_on)
		? Object.entries(service.depends_on).map(([name, options]) => ({
				name,
				optional: isJsonObject(options) && options.required === false,
			}))
		: strings(service.depends_on).map((name) => ({ name, optional: false }));
	const shared = namespaces(service)
		.filter((mode) => mode.startsWith("service:"))
		.map((mode) => mode.slice("service:".length));
	const linked = [
		...strings(service.links),
		...strings(service.volumes_from).filter(
			(name) => !name.startsWith("container:"),
		),
	].map((name) => name.split(":")[0] ?? "");
	return [
		...dependencies,
		...[...shared, ...linked].map((name) => ({ name, optional: false })),
	];
}

function sharesOutsideContainer(service: JsonObject): boolean {
	return (
		strings(service.external_links).length > 0 ||
		[...namespaces(service), ...strings(service.volumes_from)].some((value) =>
			value.startsWith("container:"),
		)
	);
}

function caddyHosts(addresses: string): string[] {
	return addresses
		.split(/[\s,]+/u)
		.map((address) =>
			address.replace(/^[a-z]+:\/\//iu, "").replace(/[:/].*$/u, ""),
		)
		.filter((host) => host !== "" && !/^\(.*\)$/u.test(host));
}

function routedHosts(service: JsonObject): string[] {
	return labels(service).flatMap(([name, rule]) =>
		/^caddy(?:_\d+)?$/iu.test(name) && isJsonString(rule)
			? caddyHosts(rule)
			: traefikHosts(name, rule),
	);
}

function caddySnippets(services: JsonObject): Set<string> {
	return new Set(
		Object.values(services).flatMap((service) =>
			isJsonObject(service)
				? labels(service).flatMap(([name, value]) =>
						/^caddy(?:_\d+)?$/iu.test(name) && isJsonString(value)
							? [...value.matchAll(/\(([^()]+)\)/gu)].map(
									([, snippet = ""]) => snippet,
								)
							: [],
					)
				: [],
		),
	);
}

function importsProxySnippet(
	service: JsonObject,
	defined: ReadonlySet<string>,
): boolean {
	return labels(service).some(
		([name, value]) =>
			/^caddy(?:_\d+)?\.(?:.*\.)?(?:\d+_)?import(?:_\d+)?$/iu.test(name) &&
			isJsonString(value) &&
			!defined.has(value.trim().split(/\s+/u)[0] ?? ""),
	);
}

function usesProxyFile(service: JsonObject): boolean {
	return labels(service).some(
		([name, value]) =>
			/^traefik\./iu.test(name) &&
			isJsonString(value) &&
			value
				.split(",")
				.map((reference) => reference.trim().toLowerCase())
				.some(
					(reference) =>
						reference.endsWith("@file") &&
						reference !== "redirect-to-https@file",
				),
	);
}

function traefikHosts(name: string, rule: JsonValue): string[] {
	return /^traefik\.(?:http|tcp)\.routers\..+\.rule$/iu.test(name) &&
		isJsonString(rule)
		? [...rule.matchAll(/\bHost(?:SNI)?\(([^()]*)\)/gu)].flatMap(
				([, hosts = ""]) =>
					[...hosts.matchAll(/[`"]([^`"]+)[`"]/gu)].map(
						([, host = ""]) => host,
					),
			)
		: [];
}

function hostnames(service: JsonObject): string[] {
	const own = isJsonString(service.hostname) ? [service.hostname] : [];
	return [...own, ...routedHosts(service)]
		.filter((name) => name !== "*")
		.map((name) => name.toLowerCase());
}

function allStrings(input: JsonObject): string[] {
	const found: string[] = [];
	const pending: JsonValue[] = [input];
	while (pending.length > 0) {
		const value = pending.pop();
		if (isJsonString(value)) found.push(value);
		else if (Array.isArray(value)) for (const item of value) pending.push(item);
		else if (isJsonObject(value))
			for (const item of Object.values(value)) pending.push(item);
	}
	return found;
}

interface VariableReference {
	readonly name: string;
	readonly optional: boolean;
}

function variableReferences(text: string): VariableReference[] {
	return [
		...text.matchAll(
			/\$(?:\$|\{([a-z_][a-z0-9_]*)(:?[-+?])?|([a-z_][a-z0-9_]*))/giu,
		),
	].flatMap(([, braced, operator = "", bare]) => {
		const name = braced ?? bare;
		return name ? [{ name, optional: /[-+]$/u.test(operator) }] : [];
	});
}

function serviceSettings(
	service: JsonValue | undefined,
): [string, JsonValue][] {
	if (!isJsonObject(service)) return [];
	const build = isJsonObject(service.build) ? service.build : {};
	return [...pairs(service.environment), ...pairs(build.args)];
}

function inheritedVariables(service: JsonObject): string[] {
	return serviceSettings(service)
		.filter(([, value]) => value === null)
		.map(([name]) => name);
}

function readsSettingsFile(service: JsonObject): boolean {
	const files = service.env_file;
	return Array.isArray(files) ? files.length > 0 : isJsonString(files);
}

const MAX_NESTED_DEFAULTS = 16;

function resolveComposeDefaults(text: string): string {
	let resolved = text;
	for (let depth = 0; depth < MAX_NESTED_DEFAULTS; depth++) {
		const next = resolved.replace(
			/\$\$|\$\{[a-z_][a-z0-9_]*:?-([^{}$]*)\}/giu,
			(match, fallback) => fallback ?? match,
		);
		if (next === resolved) break;
		resolved = next;
	}
	return resolved;
}

export interface ComposeReview {
	readonly inventory: Inventory;
	readonly platform: ComposePlatform | undefined;
}

export function composeInventory(
	text: string,
	stated?: ComposePlatform | "compose",
): ComposeReview | undefined {
	const input = parseJsonValue(resolveComposeDefaults(text));
	if (!isJsonObject(input)) return undefined;
	const { services } = input;
	if (!isJsonObject(services) || Object.keys(services).length === 0)
		return undefined;
	const inventory = new Inventory();
	const platforms = new Set<ComposePlatform>();
	const recognize = (found: ComposePlatform | undefined) => {
		if (!found || (stated && stated !== found)) return undefined;
		platforms.add(found);
		return found;
	};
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
		const supplier =
			field === "networks"
				? recognize(
						networkPlatform(name, isJsonObject(declaration) ? declaration : {}),
					)
				: undefined;
		inventory.record(
			`${prefix}/${name}`,
			kind,
			missing || external || supplier ? "unsupported" : disposition,
			supplier
				? networkReason(supplier)
				: missing
					? `Declare this ${prefix} under ${field} in the Compose file or remove every reference to it, then export and inspect again.`
					: external
						? `This ${prefix} is managed outside the Compose project. Confirm its owner and choose a destination replacement before apply.`
						: reason,
		);
	};
	const recordUnreadableName = (owner: string) =>
		inventory.record(
			`manifest/${owner}`,
			"manifest",
			"unsupported",
			"A name declared here contains a variable or another character that cannot be read. Use a literal name or give the variable a default, then export and inspect again.",
		);
	const texts = allStrings(input);
	const snippets = caddySnippets(services);
	const variables = new Set(
		texts
			.flatMap(variableReferences)
			.filter(({ optional }) => !optional)
			.map(({ name }) => name),
	);
	const recordVariable = (name: string, owner: string) => {
		if (/^[a-z0-9_][a-z0-9_.-]*$/iu.test(name)) variables.add(name);
		else recordUnreadableName(owner);
	};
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
				recordVariable(declaration.environment, `config/${name}`);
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
		const askOwner =
			isJsonString(service.image) &&
			!isDatabaseImage(service.image) &&
			!isJsonObject(service.build) &&
			writesVolume(name, services);
		const instructions = [];
		if (askOwner) instructions.push(reasons.storedData);
		if (unsupported)
			instructions.push(
				"Remove privileged mode, host networking, bind mounts, undeclared volumes and links to outside containers, or review this service manually before apply.",
			);
		else if (kind === "database") instructions.push(reasons.database);
		else if (kind === "scheduled-job") instructions.push(reasons.schedule);
		else if (!askOwner) instructions.push(reasons.service);
		inventory.record(
			`service/${name}`,
			kind,
			unsupported
				? "unsupported"
				: kind === "database" || askOwner
					? "move-separately"
					: "recreate",
			instructions.join(" "),
		);
		for (const field of declarationFields)
			for (const reference of references(service, field)) {
				if (isJsonString(reference) && resourceName.test(reference)) {
					recordReference(field, reference);
					inventory.require(
						`service/${name}`,
						`${declarations[field][0]}/${reference}`,
					);
				} else recordUnreadableName(`service/${name}`);
			}
		for (const { name: required, optional } of serviceDependencies(service)) {
			const present = Object.hasOwn(services, required);
			if (optional && !present) continue;
			if (!resourceName.test(required)) {
				recordUnreadableName(`service/${name}`);
				continue;
			}
			inventory.require(`service/${name}`, `service/${required}`);
			if (!present)
				inventory.record(
					`service/${required}`,
					"service-reference",
					"unsupported",
					"Another service depends on this one, but the export does not declare it. Add the service or remove the dependency, then export and inspect again.",
				);
		}
		for (const hostname of hostnames(service))
			if (resourceName.test(hostname)) {
				inventory.record(
					`hostname/${hostname}`,
					"hostname",
					"adopt",
					reasons.hostname,
				);
				inventory.require(`hostname/${hostname}`, `service/${name}`);
			} else recordUnreadableName(`service/${name}`);
		for (const [label] of labels(service)) {
			const reason = recognize(labelPlatform(label))
				? unsupportedLabelReason(label)
				: undefined;
			if (!reason) continue;
			if (resourceName.test(label))
				inventory.record(
					`platform-label/${label}`,
					"manifest",
					"unsupported",
					reason,
				);
			else recordUnreadableName(`service/${name}`);
		}
		if (usesProxyFile(service) || importsProxySnippet(service, snippets))
			inventory.record(
				`proxy-rule/${name}`,
				"manifest",
				"unsupported",
				"A route for this service uses a rule defined on the source proxy, which the export does not include. It may control access. Recreate it at the destination and remove the reference, then export and inspect again.",
			);
		recognize(mountPlatform(mounts));
		for (const variable of inheritedVariables(service))
			recordVariable(variable, `service/${name}`);
		if (readsSettingsFile(service))
			inventory.record(
				`env-file/${name}`,
				"manifest",
				"unsupported",
				"This service reads settings from a file that the export does not include. Declare each setting name under environment or secrets, then export and inspect again.",
			);
	}
	const shared = texts.flatMap(sharedVariables);
	for (const variable of shared)
		if (variable.reserved) recognize(variable.platform);
	const referenced = variableReferences(text).map(({ name }) => name);
	const settings = Object.entries(services).flatMap(([owner, service]) =>
		serviceSettings(service).map(([name, value]) => ({ owner, name, value })),
	);
	const unset = new Set([
		...variables,
		...referenced,
		...settings.flatMap(({ name, value }) => (value === "" ? [name] : [])),
	]);
	const [marked] = [...platforms].sort();
	if (!stated && hasCoolifyVariables(unset)) recognize("coolify");
	const platform =
		stated === "compose" ? undefined : (stated ?? marked ?? [...platforms][0]);
	if (!stated && platforms.size > 1)
		inventory.record(
			"manifest/platform",
			"manifest",
			"unsupported",
			"This file has marks of both Coolify and Dokploy. Confirm which one runs the app, then inspect again with source=coolify or source=dokploy.",
		);
	for (const [name, service] of Object.entries(services)) {
		if (!isJsonObject(service) || !isJsonArray(service.volumes)) continue;
		const reason =
			platform && keepsPlatformFiles(service.volumes)
				? hostFolderReason(platform)
				: writesHostPath(service.volumes)
					? hostPathReason
					: undefined;
		if (readsHostPath(service.volumes)) {
			inventory.record(
				`host-file/${name}`,
				"config",
				"unsupported",
				hostFileReason,
			);
			inventory.require(`service/${name}`, `host-file/${name}`);
		}
		if (!reason) continue;
		inventory.record(`host-folder/${name}`, "volume", "unsupported", reason);
		inventory.require(`service/${name}`, `host-folder/${name}`);
	}
	const undecided = !stated && !platform;
	const generated = stated ? stated === "coolify" : platforms.has("coolify");
	const settingTemplates = new Set(
		settings
			.flatMap(({ value }) => (isJsonString(value) ? [value] : []))
			.flatMap(sharedVariables)
			.map(({ name }) => name),
	);
	for (const variable of shared) {
		const supplied = stated
			? stated === variable.platform
			: platforms.has(variable.platform);
		const unresolved =
			variable.platform === "dokploy"
				? !variable.escaped
				: undecided && settingTemplates.has(variable.name);
		if (!supplied && !unresolved) continue;
		if (resourceName.test(variable.name))
			inventory.record(
				`shared-variable/${variable.name}`,
				"variable-reference",
				"unsupported",
				supplied
					? sharedVariableReason(variable.platform)
					: unresolvedTemplateReason(variable.platform),
			);
		else recordUnreadableName("shared-variables");
	}
	if (generated) {
		for (const name of referenced)
			if (generatedVariableReason(name) || isInjectedVariable(name))
				variables.add(name);
		for (const [name, service] of Object.entries(services)) {
			const entry = inventory.find(`service/${name}`);
			if (
				entry?.kind === "worker" &&
				serviceSettings(service).some(([setting]) =>
					isServiceAddress(setting, name),
				)
			)
				inventory.record(entry.id, "web", entry.disposition, entry.reason);
		}
		for (const { owner, name, value } of settings)
			if (
				generatedVariableReason(name) ||
				(value === "" && isInjectedVariable(name))
			)
				recordVariable(name, `service/${owner}`);
	}
	if (undecided)
		for (const { owner, name, value } of settings)
			if (value === "" && generatedVariableReason(name))
				recordVariable(name, `service/${owner}`);
	for (const name of variables)
		inventory.record(
			`variable/${name}`,
			"variable-reference",
			"unsupported",
			(generated
				? generatedVariableReason(name)
				: undecided && generatedVariableReason(name)
					? possibleCoolifyVariableReason
					: undefined) ??
				"The export has no value for this variable. Declare it as a secret or give it a default that is not private, then export and inspect again.",
		);
	return { inventory, platform };
}
