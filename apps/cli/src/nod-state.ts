import { createHash, randomBytes } from "node:crypto";
import {
	machineRunner,
	type OwnerChannel,
	type OwnerStoreDeps,
	openInBrowser,
	ownerStore,
	signInOwnerStore,
	whichOnPath,
} from "@hobo/ci";

import { ownerStoreEnvironment } from "./owner-store-env.js";
import {
	createOwnerStoreSessions,
	type OwnerSignIn,
	type OwnerStoreEntries,
	type OwnerStoreSessions,
	ownerChannelSignIn,
} from "./owner-store-session.js";

export type NodSecrets = Readonly<{
	auth: string;
	vault: string;
	postgres: string;
}>;

const RECOVERY =
	"Cannot verify Nod’s credentials. Reconnect the original CD secret store and restore the complete Nod entry from its history. Keep existing data and retry.";
const SIGN_IN =
	"Sign in to your CD secret store for this project. Use HoBo MCP’s choose_secret_store or your configured desktop session, then retry.";

export function nodEntryName(project: string): string {
	if (!project.trim()) throw new Error(RECOVERY);
	return `HOBO_NOD_ACCESS_${createHash("sha256").update(project).digest("hex").slice(0, 32).toUpperCase()}`;
}

export function nodStorageName(project: string) {
	return nodEntryName(project).replace("ACCESS", "STORAGE");
}

function storageChecksum(name: string, vault: string, postgres: string) {
	return createHash("sha256")
		.update(`${name}.${vault}.${postgres}`)
		.digest("hex");
}

function generateEntry(name: string): string {
	const vault = randomBytes(32).toString("base64");
	const postgres = randomBytes(32).toString("hex");
	return [vault, postgres, storageChecksum(name, vault, postgres)].join(".");
}

function parseEntry(name: string, value: string) {
	const [, vault, postgres, checksum] =
		/^([A-Za-z0-9+/]{43}=)\.([a-f0-9]{64})\.([a-f0-9]{64})$/u.exec(value) ?? [];
	if (
		!vault ||
		!postgres ||
		Buffer.from(vault, "base64").toString("base64") !== vault ||
		storageChecksum(name, vault, postgres) !== checksum
	)
		throw new Error(RECOVERY);
	return { vault, postgres };
}

export async function nodSecrets(
	entries: Pick<OwnerStoreEntries, "read" | "write">,
	project: string,
	existing: boolean,
): Promise<NodSecrets> {
	try {
		const name = nodStorageName(project);
		const access = nodEntryName(project);
		const saved = await entries.read(name);
		const previous = await entries.read(access);
		if (
			(existing && (saved === undefined || previous === undefined)) ||
			(!saved && previous !== undefined)
		)
			throw new Error(RECOVERY);
		const entry = saved ?? generateEntry(name);
		const keys = parseEntry(name, entry);
		if (saved === undefined) {
			await entries.write(name, entry);
			if ((await entries.read(name)) !== entry) throw new Error(RECOVERY);
		}
		const auth = previous ?? randomBytes(32).toString("hex");
		if (!/^[a-f0-9]{64}$/u.test(auth) || auth === keys.postgres)
			throw new Error(RECOVERY);
		if (previous === undefined) await entries.write(access, auth);
		if (
			(await entries.read(access)) !== auth ||
			(await entries.read(name)) !== entry
		)
			throw new Error(RECOVERY);
		return { auth, ...keys };
	} catch {
		throw new Error(RECOVERY);
	}
}

const terminalSignIn: OwnerSignIn = async ({ cwd, vault }) => {
	const plainEnv = ownerStoreEnvironment(process.env);
	const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
	const deps: OwnerStoreDeps = {
		cwd,
		env: plainEnv,
		noBrowser: !interactive,
		...(interactive
			? {
					runCommand: machineRunner(),
					which: (bin: string) => whichOnPath(bin),
					oauthBrowser: { open: openInBrowser, emit: () => undefined },
				}
			: undefined),
	};
	const open = (resolved = {}) =>
		ownerStore("cd", vault, { ...deps, env: { ...plainEnv, ...resolved } });
	if (!interactive) return { kind: "owner", owner: await open() };
	return signInOwnerStore({
		family: "cd",
		vault,
		open,
		deps,
		plainEnv,
		workloadOidc: undefined,
		whatIf: false,
		handOff: false,
		silent: true,
		emit: () => undefined,
	});
};

export async function getNodOwnerStore(input: {
	readonly cwd: string;
	readonly session?: Pick<OwnerStoreSessions, "status" | "entries"> | undefined;
	readonly owner?: OwnerChannel | undefined;
}): Promise<{ entries: OwnerStoreEntries; close: () => Promise<void> }> {
	const { cwd, session, owner } = input;
	let local: OwnerStoreSessions | undefined;
	try {
		if (session?.status(cwd, "cd").established)
			return {
				entries: session.entries(cwd, "cd", "initialize"),
				close: async () => undefined,
			};
		if (session && !owner) throw new Error(SIGN_IN);
		local = createOwnerStoreSessions({
			signIn: owner
				? ownerChannelSignIn({
						owner,
						deps: {
							runCommand: machineRunner(),
							which: (bin) => whichOnPath(bin),
						},
					})
				: terminalSignIn,
		});
		if ((await local.establish(cwd, "cd")).status !== "established")
			throw new Error(SIGN_IN);
		return {
			entries: local.entries(cwd, "cd", "initialize"),
			close: local.close,
		};
	} catch {
		await local?.close();
		throw new Error(SIGN_IN);
	}
}
