import type { OpenedSecretStore } from "@hobo/ci";
import { createMemorySecretsPort, type SecretsPort } from "@hobo/identity-core";
import { describe, expect, it } from "vitest";

import {
	getNodOwnerStore,
	nodEntryName,
	nodSecrets,
	nodStorageName,
} from "../src/nod-state.js";
import {
	createOwnerStoreSessions,
	type OwnerStoreEntries,
} from "../src/owner-store-session.js";

const project = "alpha-nod";
const cwd = "/synthetic/owner";
const canary = "fixture-private-material";

function memory() {
	const saved = new Map<string, string>();
	let writes = 0;
	const entries: OwnerStoreEntries = {
		read: async (name) => saved.get(name),
		write: async (name, value) => {
			writes++;
			saved.set(name, value);
		},
	};
	return { entries, saved, writes: () => writes };
}

async function signIn(
	port: SecretsPort,
	withWriteLock?: OpenedSecretStore["withWriteLock"],
) {
	const session = createOwnerStoreSessions({
		signIn: async () => ({
			kind: "owner",
			owner: {
				id: "infisical",
				chosen: true,
				missing: [],
				handOffSignIn: undefined,
				opened: {
					id: "infisical",
					port,
					reference: (name) => name,
					...(withWriteLock ? { withWriteLock } : undefined),
				},
				infisicalFolder: undefined,
				unopened: undefined,
				stage: async () => {
					throw new Error("Unexpected store setup");
				},
			},
		}),
	});
	await session.establish(cwd, "cd");
	return session;
}

describe("Nod owner custody", () => {
	it("keeps three independent 32-byte secrets in separate confirmed access and storage entries per project", async () => {
		const { entries, saved, writes } = memory();
		const first = await nodSecrets(entries, project, false);
		expect(writes()).toBe(2);
		expect(saved.get(nodEntryName(project)) === first.auth).toBe(true);
		expect(await nodSecrets(entries, project, true)).toEqual(first);
		expect(await nodSecrets(entries, project, false)).toEqual(first);
		expect(writes()).toBe(2);
		expect(saved.get(nodStorageName(project))).not.toContain(first.auth);
		const second = await nodSecrets(entries, "alpha_nod", false);
		const bytes = [first, second].flatMap(({ auth, vault, postgres }) => [
			Buffer.from(auth, "hex"),
			Buffer.from(vault, "base64"),
			Buffer.from(postgres, "hex"),
		]);
		expect(bytes.every((key) => key.byteLength === 32)).toBe(true);
		expect(new Set(bytes.map((key) => key.toString("hex"))).size).toBe(6);
		expect(saved.size).toBe(4);
	});

	it("allows owner access rotation without changing the vault key or database password", async () => {
		const { entries, saved } = memory();
		const original = await nodSecrets(entries, project, false);
		const rotated = "1".repeat(64);
		const name = nodEntryName(project);
		saved.set(name, saved.get(name)?.replace(original.auth, rotated) ?? "");
		expect(await nodSecrets(entries, project, true)).toEqual({
			...original,
			auth: rotated,
		});
	});

	it("blocks missing, partial, corrupt and misplaced storage keys without a write", async () => {
		const { entries, saved, writes } = memory();
		await expect(nodSecrets(entries, project, true)).rejects.toThrow(
			/restore/u,
		);
		const original = await nodSecrets(entries, "other", false);
		const entry = saved.get(nodStorageName("other")) ?? "";
		for (const bad of ["", canary, entry.slice(0, -1), entry]) {
			saved.set(nodStorageName(project), bad);
			await expect(nodSecrets(entries, project, false)).rejects.toThrow(
				/restore/u,
			);
		}
		saved.set(
			nodStorageName("other"),
			entry.replace(original.postgres, "0".repeat(64)),
		);
		await expect(nodSecrets(entries, "other", true)).rejects.toThrow(
			/restore/u,
		);
		expect(writes()).toBe(2);
	});

	it("redacts a lost write acknowledgement and resumes with the stored value on retry", async () => {
		const { entries, writes } = memory();
		const interrupted: OwnerStoreEntries = {
			...entries,
			write: async (name, value) => {
				await entries.write(name, value);
				throw new Error(`${canary} ${value}`);
			},
		};
		await expect(nodSecrets(interrupted, project, false)).rejects.toThrow(
			/^Cannot verify Nod’s credentials\.[^.]+\.[^.]+\.$/u,
		);
		await expect(nodSecrets(entries, project, false)).resolves.toBeDefined();
		expect(writes()).toBe(2);
	});

	it("refuses a different valid entry on readback after creation", async () => {
		const { entries, saved } = memory();
		await nodSecrets(entries, project, false);
		let reads = 0;
		await expect(
			nodSecrets(
				{
					read: async (name) => (++reads === 1 ? undefined : saved.get(name)),
					write: async () => undefined,
				},
				project,
				false,
			),
		).rejects.toThrow(/restore/u);
		expect(reads).toBe(2);
	});
});

describe("Nod CD store adapter", () => {
	it("uses the established session, guarded first write and no mutation after the session closes", async () => {
		const port = createMemorySecretsPort();
		let locks = 0;
		const session = await signIn(port, async (operation) => {
			locks++;
			return operation();
		});
		const store = await getNodOwnerStore({ session, cwd });
		await nodSecrets(store.entries, project, false);
		expect(locks).toBe(2);
		await store.close();
		expect(session.status(cwd, "cd").established).toBe(true);
		await session.close();
		await expect(nodSecrets(store.entries, project, false)).rejects.toThrow(
			/restore/u,
		);
		await expect(getNodOwnerStore({ session, cwd })).rejects.toThrow(
			/Sign in/u,
		);
		expect(locks).toBe(2);
	});

	it("refuses a failed read, denied permission or empty material even on a fresh install", async () => {
		for (const failure of ["throw", "denied", "empty"]) {
			const port = createMemorySecretsPort();
			const session = await signIn(
				{
					...port,
					async access() {
						if (failure === "throw") throw new Error(canary);
						return failure === "denied"
							? { status: "denied", reason: canary, code: "permission-denied" }
							: {
									status: "ok",
									material: "",
									source: "provider-federation",
									valueRef: canary,
								};
					},
				},
				async (operation) => operation(),
			);
			const store = await getNodOwnerStore({ session, cwd });
			await expect(nodSecrets(store.entries, project, false)).rejects.toThrow(
				/^Cannot verify Nod’s credentials\./u,
			);
			expect(port.names()).toEqual([]);
			await session.close();
		}
	});

	it("never replaces another writer’s entry even when the first read was empty", async () => {
		for (const native of [true, false]) {
			const port = createMemorySecretsPort();
			const name = nodStorageName(project);
			const session = await signIn(
				native
					? {
							...port,
							createOnly: async () => ({ created: false }),
						}
					: port,
				async (operation) => {
					await port.put(name, canary);
					return operation();
				},
			);
			const store = await getNodOwnerStore({ session, cwd });
			await expect(nodSecrets(store.entries, project, false)).rejects.toThrow(
				/restore/u,
			);
			expect((await port.listVersions(name)).length).toBe(1);
			expect(await store.entries.read(name)).toBe(canary);
			await session.close();
		}
	});
});
