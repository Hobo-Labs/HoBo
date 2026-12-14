import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonTree,
} from "../json-inspect.js";

export const COMPOSE_REVIEW_MAX_BYTES = 256 * 1024;

export interface ComposeService {
	readonly name: string;
	readonly role: "web" | "worker" | "database" | "unknown";
	readonly publishedPorts: readonly number[];
	readonly privatePorts: readonly number[];
	readonly persistentMounts: number;
	readonly dependsOn: readonly string[];
	readonly blockers: readonly string[];
}

export type ComposeReview =
	| { readonly ok: false; readonly error: string }
	| {
			readonly ok: true;
			readonly services: readonly ComposeService[];
			readonly blockers: readonly string[];
	  };

const serviceName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const reserved = new Set(["__proto__", "constructor", "prototype"]);
const serviceFields = new Set([
	"image",
	"ports",
	"expose",
	"volumes",
	"depends_on",
	"privileged",
	"network_mode",
	"pid",
	"ipc",
	"uts",
	"devices",
	"cap_add",
	"command",
	"entrypoint",
	"labels",
	"environment",
	"restart",
	"networks",
	"healthcheck",
	"container_name",
	"hostname",
	"working_dir",
	"user",
]);

function roleOf(name: string, service: JsonObject): ComposeService["role"] {
	const image = isJsonString(service.image)
		? service.image.split("/").at(-1)?.split(/[:@]/, 1)[0]
		: undefined;
	if (
		/^(postgres|mysql|mariadb|mongo|redis|valkey)$/.test(image ?? "") ||
		/^(db|database|postgres|mysql)$/.test(name)
	)
		return "database";
	if (/^(worker|jobs|queue|scheduler)([._-]|$)/.test(name)) return "worker";
	if (
		/^(web|api|frontend)([._-]|$)/.test(name) ||
		image === "nginx" ||
		image === "httpd"
	)
		return "web";
	return "unknown";
}

function portNumber(value: JsonValue | undefined): number | undefined {
	if (isJsonString(value) && /^[0-9]{1,5}$/.test(value))
		return portNumber(Number(value));
	return isJsonNumber(value) &&
		Number.isInteger(value) &&
		value > 0 &&
		value <= 65535
		? value
		: undefined;
}

function portTarget(value: JsonValue, published: boolean): number | undefined {
	if (isJsonObject(value)) {
		if (
			!published ||
			(value.published !== undefined &&
				portNumber(value.published) === undefined)
		)
			return undefined;
		return portNumber(value.target);
	}
	if (!isJsonString(value)) return portNumber(value);
	const short =
		/^(?:(?:[0-9.]+|\[[a-fA-F0-9:]+\]):)?(?:(\d{1,5}):)?(\d{1,5})(?:\/(?:tcp|udp|sctp))?$/.exec(
			value,
		);
	if (!short || (!published && value.includes(":"))) return undefined;
	if (short[1] !== undefined && portNumber(short[1]) === undefined)
		return undefined;
	return portNumber(short[2]);
}

function portsOf(
	value: JsonValue | undefined,
	published: boolean,
	blockers: Set<string>,
) {
	const ports = new Set<number>();
	if (value === undefined) return ports;
	if (!isJsonArray(value)) {
		blockers.add("Check the port list format.");
		return ports;
	}
	for (const entry of value) {
		const target = portTarget(entry, published);
		if (target === undefined) blockers.add("Review unsupported port mappings.");
		else ports.add(target);
	}
	return ports;
}

function persistentMounts(
	value: JsonValue | undefined,
	volumes: JsonObject,
	blockers: Set<string>,
) {
	if (value === undefined) return 0;
	if (!isJsonArray(value)) {
		blockers.add("Check the volume list format.");
		return 0;
	}
	let count = 0;
	for (const mount of value) {
		const parts = isJsonString(mount) ? mount.split(":") : [];
		const long = isJsonObject(mount) ? mount : undefined;
		const source = long ? long.source : parts.length > 1 ? parts[0] : undefined;
		const target = long ? long.target : parts.length > 1 ? parts[1] : parts[0];
		if (
			long?.type === "bind" ||
			(isJsonString(source) && /[\\/~]|^\./.test(source))
		) {
			blockers.add("Copy files from bind mounts separately.");
			continue;
		}
		if (
			!isJsonString(target) ||
			!target.startsWith("/") ||
			parts.length > 3 ||
			(long && long.type !== "volume" && long.type !== "tmpfs")
		) {
			blockers.add("Review unsupported storage mounts.");
			continue;
		}
		if (long?.type === "tmpfs") continue;
		if (
			source !== undefined &&
			(!isJsonString(source) || !Object.hasOwn(volumes, source))
		)
			blockers.add("Identify the source of each undeclared volume.");
		count++;
	}
	return count;
}

function dependenciesOf(
	value: JsonValue | undefined,
	names: Set<string>,
	blockers: Set<string>,
) {
	if (value === undefined) return [];
	const dependencies = new Set<string>();
	const refs = isJsonObject(value) ? Object.keys(value) : value;
	if (!isJsonArray(refs)) {
		blockers.add("Check the dependency list format.");
		return [];
	}
	for (const name of refs) {
		if (!isJsonString(name) || !names.has(name))
			blockers.add("Resolve missing service dependencies.");
		else dependencies.add(name);
	}
	return [...dependencies].sort();
}

function inspectService(
	name: string,
	value: JsonValue,
	names: Set<string>,
	volumes: JsonObject,
): ComposeService {
	const blockers = new Set<string>();
	const service = isJsonObject(value) ? value : {};
	if (!isJsonString(service.image) || !service.image.trim())
		blockers.add("Identify the service image before moving.");
	if (Object.keys(service).some((key) => !serviceFields.has(key)))
		blockers.add("Review unsupported service settings.");
	if (service.privileged !== undefined && service.privileged !== false)
		blockers.add("Remove privileged mode or arrange an isolated host.");
	if (
		["network_mode", "pid", "ipc", "uts", "devices", "cap_add"].some((key) =>
			Object.hasOwn(service, key),
		)
	)
		blockers.add("Review host access and isolation requirements.");
	const published = portsOf(service.ports, true, blockers);
	const privatePorts = portsOf(service.expose, false, blockers);
	for (const port of published) privatePorts.delete(port);
	return {
		name,
		role: roleOf(name, service),
		publishedPorts: [...published].sort((a, b) => a - b),
		privatePorts: [...privatePorts].sort((a, b) => a - b),
		persistentMounts: persistentMounts(service.volumes, volumes, blockers),
		dependsOn: dependenciesOf(service.depends_on, names, blockers),
		blockers: [...blockers].sort(),
	};
}

export function reviewComposeJson(input: string): ComposeReview {
	if (
		input.length > COMPOSE_REVIEW_MAX_BYTES ||
		new TextEncoder().encode(input).length > COMPOSE_REVIEW_MAX_BYTES
	)
		return {
			ok: false,
			error: "Choose a Compose JSON export no larger than 256 KiB.",
		};
	let project: JsonValue;
	try {
		project = parseJsonTree(input);
	} catch {
		return { ok: false, error: "Choose a valid Compose JSON export." };
	}
	if (!isJsonObject(project) || !isJsonObject(project.services))
		return {
			ok: false,
			error: "Choose a Compose project with a services object.",
		};
	const entries = Object.entries(project.services);
	if (entries.length < 1 || entries.length > 64)
		return { ok: false, error: "Review between 1 and 64 services at a time." };
	const names = new Set(entries.map(([name]) => name));
	if ([...names].some((name) => !serviceName.test(name) || reserved.has(name)))
		return { ok: false, error: "Review service names before importing." };
	const blockers = [];
	if (
		Object.keys(project).some(
			(key) =>
				!["name", "version", "volumes", "networks", "services"].includes(key),
		)
	)
		blockers.push("Review unsupported project settings.");
	if (project.volumes !== undefined && !isJsonObject(project.volumes))
		blockers.push("Check the project volume declarations.");
	const volumes = isJsonObject(project.volumes) ? project.volumes : {};
	const services = entries
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([name, value]) => inspectService(name, value, names, volumes));
	return { ok: true, services, blockers };
}
