import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	localAccessCredential,
	resolveLocalContainerSecrets,
	stopAbandonedLocalContainers,
	stopInterruptedLocalStart,
} from "../src/local-containers.js";
import { LocalStateLockBusyError } from "../src/local-state-lock.js";
import {
	createOwnerStoreSessions,
	type OwnerStoreEntries,
} from "../src/owner-store-session.js";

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
const withAccess = { ACCESS: "hex", ...keys };
const password = Buffer.alloc(32, 0xab).toString("hex");
const vault = Buffer.alloc(32, 0xcd).toString("base64");

async function fixture(
	secrets: Record<string, string> = keys,
	accessSecret?: string,
) {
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
		accessSecret,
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
		accessKey: `${prefix}ACCESS`,
		passwordKey: `${prefix}PASSWORD`,
		vaultKey: `${prefix}VAULT`,
		projectName: `hobo-${id.slice(0, 20)}`,
		resolve: async () =>
			(await resolveLocalContainerSecrets(input, volumes)).secrets,
		prepare: async (rotateAccess = false) => {
			const { secrets, accessSecret, resumedSetup, rotation } =
				await resolveLocalContainerSecrets({ ...input, rotateAccess }, volumes);
			return { secrets, accessSecret, resumedSetup, rotation };
		},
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
	await expect(app.resolve()).rejects.toMatchObject({
		status: "restore_required",
		entries: [app.vaultKey],
	});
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
		await expect(app.resolve()).rejects.toMatchObject({
			status: "setup_unfinished",
		});
		app.volumes.mockResolvedValue(true);
		await expect(app.resolve()).rejects.toMatchObject({
			status: "restore_required",
		});
		expect(app.ownerEntries.write).not.toHaveBeenCalled();
	},
);

it("does not return an unconfirmed owner-store write", async () => {
	const app = await fixture();
	app.ownerEntries.write.mockResolvedValueOnce(undefined);
	await expect(app.resolve()).rejects.toMatchObject({
		status: "setup_unfinished",
		entries: [app.passwordKey],
	});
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

it("gives two projects different entries and no shared value", async () => {
	const [first, second] = [await fixture(), await fixture()];
	const values = [await first.resolve(), await second.resolve()].flatMap(
		(secrets) => Object.values(secrets),
	);
	expect(new Set(values).size).toBe(4);
	expect([...first.values.keys()]).not.toEqual([...second.values.keys()]);
});

it("resumes a setup that failed between credential writes with the saved values", async () => {
	const app = await fixture();
	app.ownerEntries.write.mockImplementationOnce(async (name, value) => {
		app.values.set(name, value);
		app.ownerEntries.write.mockRejectedValueOnce(new Error("store offline"));
	});
	await expect(app.prepare()).rejects.toMatchObject({
		status: "setup_unfinished",
		entries: [app.vaultKey],
	});
	const saved = app.values.get(app.passwordKey);
	expect(app.values.size).toBe(1);
	const resumed = await app.prepare();
	expect(resumed.resumedSetup).toBe(true);
	expect(resumed.secrets.PASSWORD).toBe(saved);
	app.volumes.mockResolvedValue(true);
	await expect(app.prepare()).resolves.toEqual({
		...resumed,
		resumedSetup: false,
	});
});

it("replaces only the approved access credential and keeps the rest on existing data", async () => {
	const app = await fixture(withAccess, "ACCESS");
	const initial = await app.prepare();
	expect(initial).toMatchObject({
		accessSecret: "ACCESS",
		resumedSetup: false,
	});
	expect(initial.rotation).toBeUndefined();
	app.volumes.mockResolvedValue(true);
	app.ownerEntries.write.mockClear();
	const { rotation, secrets } = await app.prepare(true);
	expect(rotation?.entry).toBe(app.accessKey);
	expect(secrets).toEqual(initial.secrets);
	expect(app.ownerEntries.write).not.toHaveBeenCalled();
	const replaced = await rotation?.save();
	expect(replaced).toEqual({ ACCESS: app.values.get(app.accessKey) });
	expect(replaced?.ACCESS).not.toBe(initial.secrets.ACCESS);
	expect(app.ownerEntries.write.mock.calls.map(([name]) => name)).toEqual([
		app.accessKey,
	]);
	await expect(app.resolve()).resolves.toEqual({ ...secrets, ...replaced });
});

it("recovers a missing access credential only by rotation and never while other entries are missing", async () => {
	const app = await fixture(withAccess, "ACCESS");
	app.volumes.mockResolvedValue(true);
	await expect(app.prepare(true)).rejects.toMatchObject({
		status: "restore_required",
		entries: [app.passwordKey, app.vaultKey],
	});
	app.values.set(app.passwordKey, password);
	app.values.set(app.vaultKey, vault);
	await expect(app.prepare()).rejects.toMatchObject({
		status: "access_missing",
		entries: [app.accessKey],
	});
	expect(app.ownerEntries.write).not.toHaveBeenCalled();
	const { rotation, secrets } = await app.prepare(true);
	expect(secrets).toEqual({ PASSWORD: password, VAULT: vault });
	const replaced = await rotation?.save();
	expect(replaced?.ACCESS).toMatch(/^[0-9a-f]{64}$/u);
	expect(replaced).toEqual({ ACCESS: app.values.get(app.accessKey) });
});

it("reports a rotation that the owner store did not confirm", async () => {
	const app = await fixture(withAccess, "ACCESS");
	const { secrets } = await app.prepare();
	app.volumes.mockResolvedValue(true);
	const { rotation } = await app.prepare(true);
	const unconfirmed = {
		status: "access_unconfirmed",
		entries: [app.accessKey],
	};
	app.ownerEntries.write.mockResolvedValueOnce(undefined);
	await expect(rotation?.save()).rejects.toMatchObject(unconfirmed);
	await expect(app.resolve()).resolves.toEqual(secrets);
	app.ownerEntries.write.mockImplementationOnce(async (name, value) => {
		app.values.set(name, value);
		throw new Error("response timed out");
	});
	await expect(rotation?.save()).rejects.toMatchObject(unconfirmed);
	app.ownerEntries.read.mockRejectedValueOnce(new Error("store offline"));
	await expect(rotation?.save()).rejects.toMatchObject(unconfirmed);
	await expect(rotation?.save()).resolves.toHaveProperty("ACCESS");
});

it("marks credentials read before a rotation as stale even when its value was not confirmed", async () => {
	const app = await fixture(withAccess, "ACCESS");
	const earlier = await resolveLocalContainerSecrets(app.input, app.volumes);
	await expect(earlier.current()).resolves.toBe(true);
	const { rotation } = await app.prepare(true);
	await expect(earlier.current()).resolves.toBe(true);
	app.ownerEntries.write.mockRejectedValueOnce(new Error("store offline"));
	await expect(rotation?.save()).rejects.toThrow("did not confirm");
	await expect(earlier.current()).resolves.toBe(false);
	const later = await resolveLocalContainerSecrets(app.input, app.volumes);
	await expect(later.current()).resolves.toBe(true);
});

it("reports an unconfirmed sign-out without losing the credentials, the rotation or the refusal", async () => {
	const app = await fixture(withAccess, "ACCESS");
	const close = vi.fn(async () => {
		throw new Error("access token was not revoked");
	});
	const onSignOutFailure = vi.fn();
	const { ownerEntries, ...input } = app.input;
	const resolve = (rotateAccess: boolean) =>
		resolveLocalContainerSecrets(
			{
				...input,
				rotateAccess,
				onSignOutFailure,
				openSession: () => ({
					establish: async () => ({
						status: "established",
						store: "Infisical",
					}),
					entries: () => ownerEntries,
					close,
				}),
			},
			app.volumes,
		);
	const { secrets } = await resolve(false);
	expect(Object.keys(secrets).sort()).toEqual(["ACCESS", "PASSWORD", "VAULT"]);
	expect(onSignOutFailure.mock.calls).toEqual([
		["access token was not revoked"],
	]);
	app.volumes.mockResolvedValue(true);
	{
		await using rotating = await resolve(true);
		expect(close).toHaveBeenCalledTimes(1);
		await expect(rotating.rotation?.save()).resolves.toHaveProperty("ACCESS");
		expect(close).toHaveBeenCalledTimes(2);
	}
	expect(close).toHaveBeenCalledTimes(2);
	app.values.delete(app.vaultKey);
	await expect(resolve(false)).rejects.toMatchObject({
		status: "restore_required",
	});
	expect(onSignOutFailure).toHaveBeenCalledTimes(3);
});

it.each([
	[{ status: "unchosen" }, "No store is chosen for this project"],
	[
		{
			status: "sign-in-needed",
			store: "Infisical",
			code: "HOBO_OWNER_STORE_UNAVAILABLE",
			reason: "Infisical refused creating the hobo project (HTTP 422)",
		},
		"Sign-in did not complete (HOBO_OWNER_STORE_UNAVAILABLE): Infisical refused creating the hobo project (HTTP 422)",
	],
	[
		{
			status: "sign-in-needed",
			store: "Bitwarden",
			code: "HOBO_OWNER_SIGN_IN",
		},
		"Sign-in did not complete (HOBO_OWNER_SIGN_IN)",
	],
] as const)(
	"says why the owner store could not be opened",
	async (state, cause) => {
		const { input, volumes } = await fixture();
		const entries = vi.fn();
		const close = vi.fn(async () => undefined);
		const failed = resolveLocalContainerSecrets(
			{
				...input,
				ownerEntries: undefined,
				openSession: () => ({ establish: async () => state, entries, close }),
			},
			volumes,
		).catch((error) => error);
		expect((await failed).refusal()).toMatchObject({
			code: "HOBO_LOCAL_STORE_UNAVAILABLE",
			message: `hobo up: The CD owner store could not be opened. No service was started and no entry was changed. ${cause}.`,
		});
		expect(entries).not.toHaveBeenCalled();
		expect(close).toHaveBeenCalledOnce();
	},
);

it("says when the calling session holds no owner store", async () => {
	const { input, volumes } = await fixture();
	const ownerEntries = createOwnerStoreSessions({
		signIn: vi.fn(),
	}).entries(input.projectDir);
	await expect(
		resolveLocalContainerSecrets({ ...input, ownerEntries }, volumes),
	).rejects.toMatchObject({
		status: "store_unavailable",
		message: expect.stringContaining(
			"This session is not signed in to a store",
		),
	});
});

it("rotates nothing without an approved access credential", async () => {
	const app = await fixture();
	const { projectDir, hoboHome } = app.input;
	await expect(app.prepare(true)).rejects.toThrow("no access credential");
	expect(app.ownerEntries.write).not.toHaveBeenCalled();
	await expect(localAccessCredential(projectDir, hoboHome)).resolves.toBe(
		undefined,
	);
	const undeclared = await fixture(keys, "ACCESS");
	await expect(undeclared.prepare()).rejects.toThrow("approved Bindle");
	const approved = await fixture(withAccess, "ACCESS");
	await expect(
		localAccessCredential(approved.input.projectDir, approved.input.hoboHome),
	).resolves.toBe("ACCESS");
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
