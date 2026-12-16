import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import type { CommandResult, CommandRunInput } from "@hobo/commands";
import { inspectSourceCommand } from "@hobo/commands/inspect-source";
import { createCommandShell } from "@hobo/commands/shell";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	parseJsonValue,
} from "./json.js";

type InventoryKind =
	| "web"
	| "worker"
	| "database"
	| "volume"
	| "scheduled-job"
	| "hostname"
	| "secret-reference";
type Disposition = "adopt" | "recreate" | "move-separately" | "unsupported";

interface InventoryEntry {
	readonly id: string;
	readonly kind: InventoryKind;
	readonly disposition: Disposition;
	readonly reason: string;
}

const MAX_EXPORT_BYTES = 1024 * 1024;
const resourceName = /^[a-z0-9][a-z0-9_.-]{0,127}$/iu;
const databaseImages = new Set([
	"postgres",
	"mysql",
	"mariadb",
	"mongodb",
	"mongo",
	"redis",
]);

async function readExport(path: string) {
	const file = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const before = await file.stat();
		if (!before.isFile() || before.size > MAX_EXPORT_BYTES) return undefined;
		const bytes = Buffer.alloc(before.size);
		const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
		const after = await file.stat();
		if (
			bytesRead !== before.size ||
			after.size !== before.size ||
			after.mtimeMs !== before.mtimeMs
		)
			return undefined;
		return parseJsonValue(bytes.toString("utf8"));
	} finally {
		await file.close();
	}
}

function serviceKind(service: JsonObject): InventoryKind {
	const image = isJsonString(service.image) ? service.image : "";
	const name = image.split("/").at(-1)?.split(/[:@]/u)[0] ?? "";
	if (databaseImages.has(name)) return "database";
	if (
		isJsonObject(service.labels) &&
		Object.hasOwn(service.labels, "hobo.schedule")
	)
		return "scheduled-job";
	return Array.isArray(service.ports) && service.ports.length > 0
		? "web"
		: "worker";
}

function migrationInventory(input: JsonObject) {
	const { services } = input;
	if (!isJsonObject(services) || Object.keys(services).length === 0)
		return undefined;
	const entries = new Map<string, InventoryEntry>();
	const record = (
		id: string,
		kind: InventoryKind,
		disposition: Disposition,
		reason: string,
	) => {
		entries.set(id, { id, kind, disposition, reason });
	};
	for (const [name, service] of Object.entries(services)) {
		if (!resourceName.test(name) || !isJsonObject(service)) return undefined;
		const kind = serviceKind(service);
		const mounts = Array.isArray(service.volumes) ? service.volumes : [];
		const secrets = Array.isArray(service.secrets) ? service.secrets : [];
		const unsupported =
			service.privileged === true ||
			service.network_mode === "host" ||
			mounts.some((mount) => !isJsonObject(mount) || mount.type === "bind");
		record(
			`service/${name}`,
			kind,
			unsupported
				? "unsupported"
				: kind === "database"
					? "move-separately"
					: "recreate",
			unsupported
				? "Privileged, host-network, or unresolved mount configuration needs a manual review."
				: kind === "database"
					? "Measure data, check backup and restore, then rehearse a separate cutover."
					: "Review the target runtime and verify the new service before switching traffic.",
		);
		for (const mount of mounts) {
			if (
				isJsonObject(mount) &&
				mount.type === "volume" &&
				isJsonString(mount.source) &&
				resourceName.test(mount.source)
			)
				record(
					`volume/${mount.source}`,
					"volume",
					"move-separately",
					"Verify ownership, data size and restore before moving this volume.",
				);
		}
		for (const value of secrets) {
			const reference = isJsonObject(value) ? value.source : value;
			if (!isJsonString(reference) || !resourceName.test(reference))
				return undefined;
			record(
				`secret/${reference}`,
				"secret-reference",
				"adopt",
				"An owner must resolve this reference in the destination before apply.",
			);
		}
		if (isJsonString(service.hostname) && resourceName.test(service.hostname))
			record(
				`hostname/${service.hostname}`,
				"hostname",
				"adopt",
				"Verify ownership and routing before reusing this hostname.",
			);
	}
	for (const [key, kind] of [
		["volumes", "volume"],
		["secrets", "secret-reference"],
	] as const) {
		const declared = input[key];
		if (declared === undefined) continue;
		if (!isJsonObject(declared)) return undefined;
		for (const name of Object.keys(declared)) {
			if (!resourceName.test(name)) return undefined;
			if (kind === "volume")
				record(
					`volume/${name}`,
					kind,
					"move-separately",
					"Verify ownership, data size and restore before moving this volume.",
				);
			else
				record(
					`secret/${name}`,
					kind,
					"adopt",
					"An owner must resolve this reference in the destination before apply.",
				);
		}
	}
	return [...entries.values()].sort((a, b) => a.id.localeCompare(b.id));
}

async function inspectImport(input: CommandRunInput): Promise<CommandResult> {
	const [file] = input.args.slice(1);
	if (!file?.startsWith("file=")) return inspectSourceCommand(input);
	const exported =
		input.args.length === 2
			? await readExport(resolve(input.context.cwd, file.slice(5))).catch(
					() => undefined,
				)
			: undefined;
	const entries = isJsonObject(exported)
		? migrationInventory(exported)
		: undefined;
	if (!entries)
		return {
			ok: false,
			status: "refused",
			code: "HOBO_IMPORT_INVENTORY_INVALID",
			message:
				"Provide a local Compose JSON export under one megabyte using hobo import inspect file=<path>.",
		};
	const inventoryDigest = `sha256:${createHash("sha256").update(JSON.stringify(entries)).digest("hex")}`;
	return {
		status: "review",
		message: `Inventoried ${entries.length} resources for migration review. No changes were made.`,
		data: {
			inventoryDigest,
			entries,
			applyReady: false,
			ownership: "source-owner",
			dataSize: "unknown",
			downtime: "unknown",
			backup: "Required before moving databases or volumes.",
			rollback:
				"Keep the source running and retain its route until the destination passes its health checks.",
		},
	};
}

export function runImportInspection(
	args: readonly string[],
): ReturnType<ReturnType<typeof createCommandShell>["run"]> {
	return createCommandShell({
		commands: { import: { run: inspectImport } },
		contextFactory: async ({ cwd }) => ({
			cwd,
			projectDir: null,
			identity: null,
			clients: { runtime: "offline", readApi: "offline" },
		}),
	}).run(args);
}
