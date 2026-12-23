import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	localContainerRestart,
	resolveLocalContainerSecrets,
	stopAbandonedLocalContainers,
	stopInterruptedLocalStart,
} from "../src/local-containers.js";
import { LocalStateLockBusyError } from "../src/local-state-lock.js";
import type { OwnerStoreEntries } from "../src/owner-store-session.js";

const roots: string[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(
		roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
	);
});

function hash(input: string) {
	return createHash("sha256").update(input).digest("hex");
}

const keys = { PASSWORD: "hex", VAULT: "base64" };
const password = Buffer.alloc(32, 0xab).toString("hex");
const vault = Buffer.alloc(32, 0xcd).toString("base64");

async function fixture(secrets: Record<string, string> = keys) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "hobo-owner-")));
	roots.push(root);
	const projectDir = join(root, "fixture");
	const hoboHome = join(root, "home");
	const approvals = join(hoboHome, "local-containers");
	await mkdir(projectDir);
	await mkdir(approvals, { recursive: true, mode: 0o700 });
	const id = hash(projectDir);
	const prefix = `HOBO_${id.slice(0, 16).toUpperCase()}_`;
	const policy = JSON.stringify({
		schemaVersion: "hobo.local-containers/v1",
		projectDir,
		composeSha256: hash("fixture"),
		images: { web: `sha256:${hash("web")}` },
		assets: {},
		files: {},
		secrets,
	});
	await writeFile(join(approvals, `${id}.json`), policy, { mode: 0o600 });
	const values = new Map<string, string>();
	const ownerEntries = {
		read: vi.fn(async (name: string) => values.get(name)),
		write: vi.fn(async (name: string, value: string) => {
			values.set(name, value);
		}),
	} satisfies OwnerStoreEntries;
	const input = {
		projectDir,
		hoboHome,
		digest: `sha256:${hash(policy)}`,
		ownerEntries,
	};
	const volumes = vi.fn(async (_projectName: string) => false);
	return {
		input,
		ownerEntries,
		values,
		volumes,
		passwordKey: `${prefix}PASSWORD`,
		vaultKey: `${prefix}VAULT`,
		projectName: `hobo-${id.slice(0, 20)}`,
		resolve: () => resolveLocalContainerSecrets(input, volumes),
	};
}

it("writes missing credentials only once and reuses the persisted values by project", async () => {
	const app = await fixture();
	const initial = await app.resolve();
	expect(app.volumes).toHaveBeenCalledWith(app.projectName);
	expect(app.ownerEntries.write).toHaveBeenCalledTimes(2);
	expect(initial.PASSWORD).toMatch(/^[0-9a-f]{64}$/u);
	expect(initial.VAULT).toMatch(/^[A-Za-z0-9+/]{43}=$/u);
	expect(initial).toEqual({
		PASSWORD: app.values.get(app.passwordKey),
		VAULT: app.values.get(app.vaultKey),
	});
	await expect(app.resolve()).resolves.toEqual(initial);
	app.volumes.mockResolvedValue(true);
	await expect(app.resolve()).resolves.toEqual(initial);
	expect(app.ownerEntries.write).toHaveBeenCalledTimes(2);
});

it("retains valid owner entries while creating a missing credential on first deployment", async () => {
	const app = await fixture();
	app.values.set(app.passwordKey, password);
	const initial = await app.resolve();
	expect(initial.PASSWORD).toBe(password);
	expect(app.ownerEntries.write).toHaveBeenCalledTimes(1);
	expect(app.ownerEntries.write).toHaveBeenCalledWith(
		app.vaultKey,
		initial.VAULT,
	);
});

it("refuses to replace missing credentials when the project already has data", async () => {
	const app = await fixture();
	app.volumes.mockResolvedValue(true);
	app.values.set(app.passwordKey, password);
	await expect(app.resolve()).rejects.toThrow("Restore the original");
	expect(app.ownerEntries.write).not.toHaveBeenCalled();
	expect(app.values.get(app.passwordKey)).toBe(password);
	app.values.set(app.vaultKey, vault);
	await expect(app.resolve()).resolves.toEqual({
		PASSWORD: password,
		VAULT: vault,
	});
});

it.each([
	["wrong length", password.slice(2), vault],
	["noncanonical hex", password.toUpperCase(), vault],
	["noncanonical base64", password, vault.slice(0, -1)],
])(
	"rejects %s without overwriting owner values",
	async (_reason, storedPassword, storedVault) => {
		const app = await fixture();
		app.values.set(app.passwordKey, storedPassword);
		app.values.set(app.vaultKey, storedVault);
		await expect(app.resolve()).rejects.toThrow("Restore the original");
		expect(app.ownerEntries.write).not.toHaveBeenCalled();
	},
);

it("does not return an unconfirmed owner-store write", async () => {
	const app = await fixture();
	app.ownerEntries.write.mockResolvedValueOnce(undefined);
	await expect(app.resolve()).rejects.toThrow("Restore the original");
	expect(app.values.size).toBe(0);
});

it("fails closed on missing volume evidence and releases the credential lock", async () => {
	const app = await fixture();
	app.volumes.mockRejectedValueOnce(new Error("volume inventory unavailable"));
	await expect(app.resolve()).rejects.toThrow("volume inventory unavailable");
	expect(app.ownerEntries.read).not.toHaveBeenCalled();
	expect(app.ownerEntries.write).not.toHaveBeenCalled();
	await expect(app.resolve()).resolves.toHaveProperty("PASSWORD");
});

it("blocks a concurrent writer for the same owner approval", async () => {
	const app = await fixture();
	app.volumes.mockImplementationOnce(async () => {
		await expect(app.resolve()).rejects.toBeInstanceOf(LocalStateLockBusyError);
		expect(app.ownerEntries.write).not.toHaveBeenCalled();
		return false;
	});
	const original = await app.resolve();
	expect(app.volumes).toHaveBeenCalledTimes(1);
	await expect(app.resolve()).resolves.toEqual(original);
	expect(app.ownerEntries.write).toHaveBeenCalledTimes(2);
});

it("opens no entries or volume inventory for empty or stale policy", async () => {
	for (const secrets of [{}, keys]) {
		const app = await fixture(secrets);
		if (Object.keys(secrets).length) {
			await expect(
				resolveLocalContainerSecrets(
					{ ...app.input, digest: `sha256:${hash("changed")}` },
					app.volumes,
				),
			).rejects.toThrow("Local approval changed");
		} else await expect(app.resolve()).resolves.toEqual({});
		expect(app.volumes).not.toHaveBeenCalled();
		expect(app.ownerEntries.write).not.toHaveBeenCalled();
		expect(app.ownerEntries.read).not.toHaveBeenCalled();
	}
});

it.runIf(process.platform === "linux")(
	"denies another account a restart or stop without reading entries or touching containers",
	async () => {
		const app = await fixture();
		const { projectDir, hoboHome } = app.input;
		await app.resolve();
		app.ownerEntries.read.mockClear();
		app.volumes.mockClear();
		const remove = vi.fn(async (_project: { projectName: string }) => true);
		const owner = process.getuid?.() ?? 0;
		vi.spyOn(process, "getuid").mockReturnValue(owner + 1);
		for (const operation of [
			app.resolve,
			() =>
				stopAbandonedLocalContainers(projectDir, hoboHome, {
					remove,
					exists: async () => true,
				}),
		]) {
			const denied: Promise<object | boolean> = operation();
			await expect(denied).rejects.toThrow("differs from the approved Bindle");
			for (const state of [app.projectName, projectDir, ...app.values.values()])
				await expect(denied).rejects.not.toThrow(state);
		}
		await expect(
			stopInterruptedLocalStart(projectDir, hoboHome, remove),
		).resolves.toBe("unconfirmed");
		expect(app.ownerEntries.read).not.toHaveBeenCalled();
		expect(app.volumes).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
	},
);

it.runIf(process.platform === "linux")(
	"stops leftovers only through the approval and keeps the lease when it is missing",
	async () => {
		const { input, projectName } = await fixture();
		const { projectDir, hoboHome } = input;
		const remove = vi.fn(async (_project: { projectName: string }) => true);
		const exists = vi.fn(async (_projectName: string) => true);
		const stop = () =>
			stopAbandonedLocalContainers(projectDir, hoboHome, { remove, exists });
		const interrupted = () =>
			stopInterruptedLocalStart(projectDir, hoboHome, remove);
		await expect(stop()).resolves.toBe(true);
		await expect(interrupted()).resolves.toBe("removed");
		expect(remove.mock.lastCall?.[0].projectName).toBe(projectName);
		remove.mockRejectedValueOnce(new Error("engine unavailable"));
		await expect(interrupted()).resolves.toBe("unconfirmed");
		remove.mockClear();
		await rm(join(hoboHome, "local-containers"), { recursive: true });
		await expect(interrupted()).resolves.toBe("none");
		await expect(stop()).rejects.toThrow("approval is missing");
		expect(exists).toHaveBeenCalledWith(projectName);
		exists.mockResolvedValue(false);
		await expect(stop()).resolves.toBe(false);
		expect(remove).not.toHaveBeenCalled();
	},
);

it.runIf(process.platform === "linux")(
	"proves a restart from new healthy start times and never from old ones",
	async () => {
		const { input } = await fixture();
		const { projectDir, hoboHome } = input;
		const before = { observedAtMs: 1000 };
		const member = {
			name: "web",
			status: "running" as const,
			health: "starting" as "healthy" | "starting",
			startedAtMs: 900,
		};
		const restart = vi.fn(async (_project: { projectName: string }) => {
			member.startedAtMs = 2000;
		});
		const read = vi.fn(async () => [{ ...member }]);
		const effect = localContainerRestart(
			projectDir,
			hoboHome,
			{ read, restart },
			5000,
		);
		member.health = "healthy";
		await expect(effect.verify({ before })).resolves.toBe(false);
		member.health = "starting";
		read.mockImplementationOnce(async () => {
			const seen = [{ ...member }];
			member.health = "healthy";
			return seen;
		});
		await effect.execute();
		expect(restart).toHaveBeenCalledTimes(1);
		expect(read).toHaveBeenCalledTimes(3);
		await expect(effect.verify({ before })).resolves.toBe(true);
		read.mockResolvedValueOnce([]);
		await expect(effect.verify({ before })).resolves.toBe(false);
		await rm(join(hoboHome, "local-containers"), { recursive: true });
		await expect(effect.execute()).rejects.toThrow();
		expect(restart).toHaveBeenCalledTimes(1);
	},
);
