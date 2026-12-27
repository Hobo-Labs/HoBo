import { createSecretKey, type KeyObject, randomBytes } from "node:crypto";
import "@hobo-labs/platform-sdk/storage/sqlite/install";
import {
	readApprovedCompose,
	readContainerApproval,
} from "./local-container-plan.js";
import {
	activeCopyName,
	hasUnfinishedRestore,
	type LocalContainerRestore,
	ownerEntryPrefix,
	type RestoreEngine,
	restoreEngine,
	restoreLocalContainers,
	sourceEntry,
} from "./local-container-restore.js";
import {
	terminalSignInFrom,
	withContainerLifecycle,
} from "./local-containers.js";
import {
	createOwnerStoreSessions,
	OwnerCredentialUnavailable,
	type OwnerStoreSessions,
} from "./owner-store-session.js";
import {
	LocalDeploymentOwnerError,
	localDeploymentHidden,
} from "./project-ownership.js";

const keyBytes = 32;

export interface ApprovedLocalContainers {
	readonly composeSha256: string;
	readonly images: Readonly<Record<string, string | undefined>>;
	readonly services: Readonly<
		Record<
			string,
			{ readonly environment?: Readonly<Record<string, string>> | undefined }
		>
	>;
}

export interface LocalContainerMaintenance {
	readonly id: string;
	readonly projectName: string;
	readonly approved: () => Promise<ApprovedLocalContainers>;
	readonly keyReference: (name: string) => `owner://${string}`;
	readonly key: (
		name: string,
		options: { readonly create: boolean; readonly replace?: boolean },
	) => Promise<KeyObject | undefined>;
	readonly savedKey: (
		reference: string,
		name: string,
	) => Promise<KeyObject | undefined>;
	readonly unfinishedRestore: () => boolean;
	readonly restore: <T>(input: LocalContainerRestore<T>) => Promise<T>;
	readonly exclusive: <T>(operation: () => Promise<T>) => Promise<T>;
	readonly close: () => Promise<void>;
}

export async function requireLocalDeploymentOwner(
	projectDir: string,
): Promise<void> {
	if (await localDeploymentHidden(projectDir))
		throw new LocalDeploymentOwnerError();
}

export async function openLocalContainerMaintenance(input: {
	readonly projectDir: string;
	readonly hoboHome: string;
	readonly openSession?: () => Pick<
		OwnerStoreSessions,
		"establish" | "entries" | "credentials" | "close"
	>;
	readonly engine?: RestoreEngine;
}): Promise<LocalContainerMaintenance> {
	const { projectDir, hoboHome } = input;
	const requireOwner = () => requireLocalDeploymentOwner(projectDir);
	async function readApproved() {
		await requireOwner();
		const recorded = await readContainerApproval(projectDir, hoboHome);
		const { services } = await readApprovedCompose(
			projectDir,
			recorded.approval,
		);
		return { ...recorded, services };
	}
	const { approval, id, projectName } = await readApproved();
	const session =
		input.openSession?.() ??
		createOwnerStoreSessions({ signIn: terminalSignInFrom(hoboHome) });
	try {
		const { status } = await session.establish(projectDir, "cd");
		if (status !== "established")
			throw new Error("Sign in to the CD owner store before continuing");
	} catch (error) {
		await session.close().catch(() => undefined);
		throw error;
	}
	const entries = session.entries(projectDir, "cd");
	const credentials = session.credentials(projectDir, "cd");

	async function stored(entry: string) {
		try {
			const { token } = await credentials.resolve(
				`owner://${entry}`,
				"local-container-maintenance",
			);
			return token;
		} catch (error) {
			if (
				error instanceof OwnerCredentialUnavailable &&
				error.reason === "not-in-store"
			)
				return undefined;
			throw error;
		}
	}

	function entryName(name: string) {
		if (
			!/^[A-Z][A-Z0-9_]{0,63}$/u.test(name) ||
			name === activeCopyName ||
			Object.hasOwn(approval.secrets, name)
		)
			throw new Error(
				"Choose a key name that the deployment does not already use",
			);
		return `${ownerEntryPrefix(id)}${name}`;
	}

	function usableKey(entry: string, value: string | undefined) {
		const bytes = Buffer.from(value ?? "", "base64");
		if (bytes.length !== keyBytes || bytes.toString("base64") !== value)
			throw new Error(
				`The owner store did not return a usable key for ${entry}. Recover the original entry from its history.`,
			);
		return createSecretKey(bytes);
	}

	return {
		id,
		projectName,
		async approved() {
			const { approval: current, services } = await readApproved();
			return {
				composeSha256: current.composeSha256,
				images: current.images,
				services,
			};
		},
		keyReference: (name) => `owner://${entryName(name)}`,
		async key(name, { create, replace = false }) {
			await requireOwner();
			const entry = entryName(name);
			const value = await stored(entry);
			if (value === undefined && !create) return undefined;
			if (value !== undefined && !replace) return usableKey(entry, value);
			const written = randomBytes(keyBytes).toString("base64");
			await entries.write(entry, written);
			const confirmed = await stored(entry);
			if (replace && confirmed !== written)
				throw new Error(
					`The owner store did not confirm that it replaced ${entry}. Run the same command again.`,
				);
			return usableKey(entry, confirmed);
		},
		async savedKey(reference, name) {
			await requireOwner();
			entryName(name);
			const source = sourceEntry(reference);
			if (source.name !== name)
				throw new Error(`The backup does not name a ${name} entry`);
			const entry = `${source.prefix}${name}`;
			const value = await stored(entry);
			return value === undefined ? undefined : usableKey(entry, value);
		},
		unfinishedRestore: () => hasUnfinishedRestore(hoboHome, id),
		restore: (restore) =>
			withContainerLifecycle(hoboHome, id, async () => {
				const { approval: current } = await readApproved();
				return restoreLocalContainers(
					{
						hoboHome,
						id,
						projectName,
						renew: current.accessSecret,
						secrets: current.secrets,
					},
					restore,
					{ read: stored, write: entries.write },
					input.engine ?? restoreEngine,
				);
			}),
		exclusive: (operation) =>
			withContainerLifecycle(hoboHome, id, async () => {
				await requireOwner();
				return operation();
			}),
		close: () => session.close(),
	};
}
