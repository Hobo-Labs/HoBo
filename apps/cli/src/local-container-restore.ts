import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { open, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { constantTimeEqual } from "@hobo/core/constant-time";
import { LocalCredentialRefusal } from "./local-container-credentials.js";
import {
	hasLocalInstallation,
	removeProjectResources,
} from "./local-container-engine.js";
import { clearSetupRecord } from "./local-container-setup.js";
import {
	acquireLocalStateLock,
	LocalStateLockBusyError,
} from "./local-state-lock.js";
import type { OwnerStoreEntries } from "./owner-store-session.js";

type Encoding = "hex" | "base64";

export interface RestoreEngine {
	readonly installed: (projectName: string) => Promise<boolean>;
	readonly remove: (projectName: string) => Promise<void>;
}

export const restoreEngine: RestoreEngine = {
	installed: hasLocalInstallation,
	remove: removeProjectResources,
};

export function isLocalCredential(
	value: string | undefined,
	encoding: Encoding,
): value is string {
	if (!value) return false;
	const bytes = Buffer.from(value, encoding);
	return bytes.length === 32 && bytes.toString(encoding) === value;
}

function projectFiles(hoboHome: string, id: string) {
	const file = (suffix: string) =>
		join(hoboHome, "local-containers", `${id}.${suffix}`);
	return {
		lock: file("sqlite"),
		rotation: file("rotation"),
		restoring: file("restoring"),
		removing: file("removing"),
		copy: file("copy"),
	};
}

export function ownerEntryPrefix(id: string) {
	return `HOBO_${id.slice(0, 16).toUpperCase()}_`;
}

export const activeCopyName = "ACTIVE_COPY";
const activeCopy = (prefix: string) => `${prefix}${activeCopyName}`;
const copyPattern = /^(HOBO_[0-9A-F]{16}_)\.[0-9a-f-]{36}$/u;

function copyRoot(copy: string, entry: string) {
	const root = copyPattern.exec(copy)?.[1];
	if (!root)
		throw new Error(
			`The record of the active copy is damaged. Recover ${entry} from the owner store's history.`,
		);
	return root;
}

async function writeSynced(path: string, content: string) {
	const file = await open(path, "w", 0o600);
	try {
		await file.writeFile(content);
		await file.sync();
	} finally {
		await file.close();
	}
	const directory = await open(dirname(path), "r");
	try {
		await directory.sync();
	} finally {
		await directory.close();
	}
}

export const hasUnfinishedRestore = (hoboHome: string, id: string) =>
	existsSync(projectFiles(hoboHome, id).restoring);

export const clearUnfinishedRestore = (hoboHome: string, id: string) =>
	rm(projectFiles(hoboHome, id).restoring, { force: true });

export const markDataRemoval = (hoboHome: string, id: string) =>
	writeSynced(projectFiles(hoboHome, id).removing, "");

export const clearDataRemoval = (hoboHome: string, id: string) =>
	rm(projectFiles(hoboHome, id).removing, { force: true });

export function refuseIncompleteData(hoboHome: string, id: string) {
	if (existsSync(projectFiles(hoboHome, id).removing))
		throw new LocalCredentialRefusal("removal_unfinished", []);
	if (hasUnfinishedRestore(hoboHome, id))
		throw new LocalCredentialRefusal("restore_unfinished", []);
}

export async function refuseInactiveCopy(
	hoboHome: string,
	id: string,
	entries: OwnerStoreEntries,
) {
	const { copy: path } = projectFiles(hoboHome, id);
	const own = activeCopy(ownerEntryPrefix(id));
	const local = existsSync(path) ? await readFile(path, "utf8") : undefined;
	const entry = local === undefined ? own : activeCopy(copyRoot(local, own));
	const recorded = await (entries.lookup?.(entry) ?? entries.read(entry));
	if (recorded !== local)
		throw new LocalCredentialRefusal("restored_elsewhere", [entry]);
}

export interface LocalContainerRestore<T> {
	readonly source: `owner://${string}`;
	readonly secrets: Readonly<Record<string, string>>;
	readonly load: () => Promise<T>;
}

export async function restoreLocalContainers<T>(
	project: {
		readonly hoboHome: string;
		readonly id: string;
		readonly projectName: string;
		readonly secrets: Readonly<Record<string, Encoding | undefined>>;
		readonly renew: string | undefined;
	},
	{ source, secrets, load }: LocalContainerRestore<T>,
	entries: OwnerStoreEntries,
	engine: RestoreEngine,
): Promise<T> {
	const { id, projectName, renew } = project;
	const files = projectFiles(project.hoboHome, id);
	const prefix = ownerEntryPrefix(id);
	const sourcePrefix = sourceEntry(source).prefix;
	const saved = Object.entries(project.secrets).flatMap(([key, encoding]) => {
		if (!encoding) return [];
		const renewed = key === renew;
		const value = renewed ? randomBytes(32).toString(encoding) : secrets[key];
		if (!isLocalCredential(value, encoding))
			throw new Error(`The backup holds no usable value for ${key}`);
		return [
			{
				name: `${prefix}${key}`,
				renewed,
				value,
			},
		];
	});
	if (!saved.length)
		throw new Error(
			"This Bindle declares no saved credentials, so HoBo cannot keep an earlier copy from starting",
		);

	async function write(name: string, value: string) {
		await entries.write(name, value);
		const stored = await entries.read(name);
		if (stored === undefined || !constantTimeEqual(stored, value))
			throw new Error(
				`The CD owner store did not confirm the restored value of ${name}`,
			);
	}

	let release: () => void;
	try {
		release = acquireLocalStateLock(files.lock);
	} catch (error) {
		if (error instanceof LocalStateLockBusyError)
			throw new Error("Another `hobo up` is starting this Bindle");
		throw error;
	}
	try {
		for (const { name, renewed, value } of saved) {
			if (renewed) continue;
			const stored = await entries.read(name);
			if (stored !== undefined && !constantTimeEqual(stored, value))
				throw new Error(
					`The CD owner store already holds a different value for ${name}. Restore into a new project folder, so that no other installation loses its key`,
				);
		}
		const repeated = existsSync(files.restoring);
		if (await engine.installed(projectName)) {
			if (!repeated)
				throw new Error(
					"This Bindle already has containers or data volumes here. Restore into a new project folder. HoBo changed nothing",
				);
			await engine.remove(projectName);
		}
		await writeSynced(files.restoring, "");
		const loaded = await load().catch(async (error) => {
			await engine
				.remove(projectName)
				.then(() => (repeated ? undefined : rm(files.restoring)))
				.catch(() => undefined);
			throw error;
		});
		for (const { name, value } of saved) await write(name, value);
		const lineage = activeCopy(sourcePrefix);
		const previous = await entries.read(lineage);
		const root =
			previous === undefined ? sourcePrefix : copyRoot(previous, lineage);
		const copy = `${root}.${randomUUID()}`;
		await writeSynced(files.copy, copy);
		await writeFile(files.rotation, randomUUID(), { mode: 0o600 });
		if (prefix !== root) await write(activeCopy(prefix), copy);
		await write(activeCopy(root), copy);
		await clearSetupRecord(project.hoboHome, id);
		await clearDataRemoval(project.hoboHome, id);
		await rm(files.restoring);
		return loaded;
	} finally {
		release();
	}
}

export function sourceEntry(reference: string) {
	const [, prefix, name] =
		/^owner:\/\/(HOBO_[0-9A-F]{16}_)([A-Z][A-Z0-9_]{0,63})$/u.exec(reference) ??
		[];
	if (!prefix || !name)
		throw new Error("The backup does not name a HoBo owner store entry");
	return { prefix, name };
}
