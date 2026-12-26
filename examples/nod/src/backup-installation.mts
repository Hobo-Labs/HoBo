import type { LocalContainerMaintenance } from "@hobo/cli/local-container-maintenance";
import { isJsonArray, parseJsonValue } from "@hobo/core/json";

import type { BackupManifest } from "./backup-archive.mts";
import { BackupFailure } from "./backup-failure.mts";
import type { BackupHost } from "./backup-host.mts";

export type Service = BackupManifest["runningServices"][number];
type Images = BackupManifest["images"];

export interface Installation {
	readonly projectName: string;
	readonly images: Readonly<Record<string, string | undefined>>;
	readonly composeSha256: string;
	readonly environment: Readonly<Record<string, string>>;
}

export interface ServiceContainer {
	readonly service: Service;
	readonly id: string;
	readonly image: string;
	readonly running: boolean;
	readonly ready: boolean;
	readonly volumes: readonly string[];
}

export const services = [
	"postgres",
	"inference",
	"model-api",
	"browser",
	"workspace",
	"runtime",
	"server",
	"ingress",
] as const satisfies readonly Service[];

const overrides = [
	"NOD_ENV_FILE",
	"NOD_AUTH_TOKEN",
	"NOD_VAULT_KEY",
	"NOD_POSTGRES_PASSWORD",
	"DATABASE_URL",
	"COMPOSE_FILE",
	"COMPOSE_PROJECT_NAME",
	"DOCKER_CONTEXT",
	"DOCKER_HOST",
];
const secretNames = [
	"NOD_AUTH_TOKEN",
	"NOD_VAULT_KEY",
	"NOD_POSTGRES_PASSWORD",
] as const;
const generatedValue = "([0-9a-f]{64}|[A-Za-z0-9+/]{43}=)";
const readinessMs = 180_000;

export type InstallationSecrets = Readonly<
	Record<(typeof secretNames)[number], string>
>;

export function refuseOverrides(names: readonly string[]) {
	const found = overrides.filter((name) => names.includes(name));
	if (found.length)
		throw new BackupFailure(
			"changed",
			`Unset ${found.join(", ")} first. A backup covers only the installation that HoBo started on this computer, with its bundled database.`,
		);
}

export async function readInstallation({
	approved,
	projectName,
}: LocalContainerMaintenance): Promise<Installation> {
	const { composeSha256, images, services } = await approved();
	const environment = services.server?.environment;
	if (!environment)
		throw new Error("Nod’s approved Compose file has no server settings.");
	return { composeSha256, environment, images, projectName };
}

const isService = (name: string | undefined): name is Service =>
	services.some((service) => service === name);

export async function readServices(host: BackupHost, projectName: string) {
	const ids = await host.docker(
		"ps",
		"--all",
		"--quiet",
		"--no-trunc",
		"--filter",
		`label=com.docker.compose.project=${projectName}`,
		"--filter",
		"label=com.docker.compose.oneoff=False",
	);
	if (!ids) return [];
	const rows = await host.docker(
		"container",
		"inspect",
		"--format",
		'{{index .Config.Labels "com.docker.compose.service"}}\t{{.Id}}\t{{.Image}}\t{{.State.Status}}\t{{if .State.Health}}{{.State.Health.Status}}{{end}}\t{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}',
		...ids.split("\n"),
	);
	return rows.split("\n").flatMap((row): ServiceContainer[] => {
		const [service, id = "", image = "", state, health, volumes = ""] =
			row.split("\t");
		if (!isService(service)) return [];
		const running = state === "running" || state === "restarting";
		return [
			{
				service,
				id,
				image,
				running,
				ready: state === "running" && (!health || health === "healthy"),
				volumes: volumes.split(" ").filter(Boolean),
			},
		];
	});
}

function approvedImages(
	found: readonly ServiceContainer[],
	{ images }: Installation,
): Images {
	const approved = (service: Service) => {
		const image = images[service];
		const container = found.find((each) => each.service === service);
		if (!container)
			throw new BackupFailure(
				"not-running",
				`Nod’s ${service} service does not exist on this computer. Run hobo up, then back up again.`,
			);
		if (!image || container.image !== image)
			throw new BackupFailure(
				"changed",
				`Nod’s ${service} service does not run the approved image. Run hobo up, then back up again.`,
			);
		return image;
	};
	return {
		browser: approved("browser"),
		inference: approved("inference"),
		ingress: approved("ingress"),
		"model-api": approved("model-api"),
		postgres: approved("postgres"),
		runtime: approved("runtime"),
		server: approved("server"),
		workspace: approved("workspace"),
	};
}

async function readEnvironment(
	host: BackupHost,
	kind: "container" | "image",
	id: string,
) {
	const value = parseJsonValue(
		await host.docker(kind, "inspect", "--format", "{{json .Config.Env}}", id),
	);
	const entries = isJsonArray(value) ? value.map(String) : [];
	return new Map(
		entries.map((entry): [string, string] => {
			const at = entry.indexOf("=");
			return [entry.slice(0, at), entry.slice(at + 1)];
		}),
	);
}

function readSecrets(
	actual: ReadonlyMap<string, string>,
	image: ReadonlyMap<string, string>,
	{ environment, projectName }: Installation,
) {
	const secrets = new Map<string, string>();
	const changed = [...actual.keys()].filter(
		(name) =>
			!Object.hasOwn(environment, name) && actual.get(name) !== image.get(name),
	);
	for (const [name, template] of Object.entries(environment)) {
		const names: string[] = [];
		const pattern = template
			.split(/(\$\{[A-Z0-9_]+\})/u)
			.map((part) => {
				const variable = /^\$\{([A-Z0-9_]+)\}$/u.exec(part)?.[1];
				if (!variable) return part.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
				if (variable === "COMPOSE_PROJECT_NAME") return projectName;
				names.push(variable);
				return generatedValue;
			})
			.join("");
		const match = new RegExp(`^${pattern}$`, "u").exec(actual.get(name) ?? "");
		if (!match) changed.push(name);
		names.forEach((variable, index) => {
			const value = match?.[index + 1];
			if (value) secrets.set(variable, value);
		});
	}
	if (changed.length)
		throw new BackupFailure(
			"changed",
			`Nod’s server runs with other settings than you approved: ${changed.sort().join(", ")}. HoBo backs up only its own local edition with the bundled database. Run hobo up to restore the approved settings.`,
		);
	const secret = (name: (typeof secretNames)[number]) => {
		const value = secrets.get(name);
		if (!value)
			throw new BackupFailure(
				"changed",
				`Nod’s server does not use ${name}. Run hobo up, then back up again.`,
			);
		return value;
	};
	return {
		NOD_AUTH_TOKEN: secret("NOD_AUTH_TOKEN"),
		NOD_VAULT_KEY: secret("NOD_VAULT_KEY"),
		NOD_POSTGRES_PASSWORD: secret("NOD_POSTGRES_PASSWORD"),
	} satisfies InstallationSecrets;
}

function neededForHealth(name: Service): readonly Service[] {
	if (name === "ingress") return ["server"];
	return name === "runtime" ? ["browser", "workspace"] : [];
}

const canStayHealthy = (name: Service, found: readonly ServiceContainer[]) =>
	neededForHealth(name).every((needed) =>
		found.some(({ running, service }) => running && service === needed),
	);

export async function inspectInstallation(
	host: BackupHost,
	installation: Installation,
) {
	const found = await readServices(host, installation.projectName);
	const images = approvedImages(found, installation);
	if (!found.some(({ service, ready }) => service === "postgres" && ready))
		throw new BackupFailure(
			"not-running",
			"Nod’s database is not running. Run hobo up, then back up again.",
		);
	const server = found.find(({ service }) => service === "server");
	const [actual, image] = await Promise.all([
		readEnvironment(host, "container", server?.id ?? ""),
		readEnvironment(host, "image", images.server),
	]);
	return {
		containers: found,
		images,
		running: services.filter((name) =>
			found.some(({ service, running }) => running && service === name),
		),
		healthy: services.filter((name) =>
			found.some(
				({ service, ready }) =>
					ready && service === name && canStayHealthy(name, found),
			),
		),
		secrets: readSecrets(actual, image, installation),
	};
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function restoreServices(
	host: BackupHost,
	projectName: string,
	before: readonly Service[],
	{
		healthy = before,
		stopExtra = true,
		timeoutMs = readinessMs,
	}: {
		readonly healthy?: readonly Service[];
		readonly stopExtra?: boolean;
		readonly timeoutMs?: number;
	} = {},
) {
	const deadline = Date.now() + timeoutMs;
	const attempted = new Set<string>();
	for (;;) {
		const found = await readServices(host, projectName).catch(() => []);
		const expected = services.flatMap((name) =>
			before.includes(name)
				? [found.find(({ service }) => service === name)]
				: [],
		);
		const extra = found.filter(
			({ service, running }) =>
				stopExtra && running && !before.includes(service),
		);
		const restored = expected.every(
			(container) =>
				container?.running &&
				(container.ready || !healthy.includes(container.service)),
		);
		if (!extra.length && restored) return;
		if (Date.now() >= deadline)
			throw new BackupFailure(
				"services",
				`HoBo could not bring every Nod service back as it was before the backup. Run hobo up now. Your data was kept.`,
			);
		for (const container of expected)
			if (container && !container.running && !attempted.has(container.id)) {
				attempted.add(container.id);
				await host
					.docker("start", container.id)
					.catch(() => attempted.delete(container.id));
			}
		for (const { id } of extra)
			await host.docker("stop", id).catch(() => undefined);
		await pause(Math.min(500, timeoutMs));
	}
}
