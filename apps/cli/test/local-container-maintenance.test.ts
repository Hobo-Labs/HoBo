import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFixtureSession, persistSession } from "@hobo/commands";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openLocalContainerMaintenance } from "../src/local-container-maintenance.js";
import { stopInterruptedLocalStart } from "../src/local-containers.js";
import { OwnerCredentialUnavailable } from "../src/owner-store-session.js";
import {
	claimLocalDeployment,
	holdLocalDeployment,
} from "../src/project-ownership.js";

const sha256 = (input: string) =>
	createHash("sha256").update(input).digest("hex");
const compose = JSON.stringify({
	services: {
		web: {
			image: "web:1",
			pull_policy: "never",
			healthcheck: {
				test: ["CMD", "true"],
				interval: "1s",
				timeout: "1s",
				retries: 1,
			},
		},
	},
	networks: {},
	volumes: {},
});

let root: string;
let projectDir: string;
let hoboHome: string;
let id: string;
const values = new Map<string, string>();
let unreachable = false;
let ignoreWrites = false;
const session = {
	establish: vi.fn(async () => ({ status: "established" }) as never),
	credentials: () => ({
		resolve: async (ref: string) => {
			if (unreachable)
				throw new OwnerCredentialUnavailable(ref, "store-unavailable");
			const token = values.get(ref.slice("owner://".length));
			if (!token) throw new OwnerCredentialUnavailable(ref, "not-in-store");
			return { token };
		},
	}),
	entries: () => ({
		read: async (name: string) => values.get(name),
		write: async (name: string, value: string) => {
			if (!ignoreWrites) values.set(name, value);
		},
	}),
	close: vi.fn(async () => undefined),
};
const open = () =>
	openLocalContainerMaintenance({
		projectDir,
		hoboHome,
		openSession: () => session,
	});

beforeEach(async () => {
	values.clear();
	unreachable = false;
	ignoreWrites = false;
	vi.clearAllMocks();
	root = await realpath(await mkdtemp(join(tmpdir(), "hobo-maintenance-")));
	projectDir = join(root, "app");
	hoboHome = join(root, "home");
	id = sha256(projectDir);
	await mkdir(projectDir);
	await mkdir(join(hoboHome, "local-containers"), {
		recursive: true,
		mode: 0o700,
	});
	await writeFile(join(projectDir, "local.compose.json"), compose);
	await writeFile(
		join(hoboHome, "local-containers", `${id}.json`),
		JSON.stringify({
			schemaVersion: "hobo.local-containers/v1",
			projectDir,
			composeSha256: sha256(compose),
			images: { web: `sha256:${sha256("web")}` },
			assets: {},
			files: {},
			secrets: { VAULT: "base64" },
		}),
		{ mode: 0o600 },
	);
});
afterEach(() => rm(root, { recursive: true, force: true }));

it("creates a maintenance key once, only when asked, and keeps deployment keys out of reach", async () => {
	const entry = `HOBO_${id.slice(0, 16).toUpperCase()}_BACKUP_KEY`;
	const first = await open();
	expect(first.keyReference("BACKUP_KEY")).toBe(`owner://${entry}`);
	expect(await first.key("BACKUP_KEY", { create: false })).toBeUndefined();
	expect(values.size).toBe(0);
	const created = await first.key("BACKUP_KEY", { create: true });
	expect(created?.symmetricKeySize).toBe(32);

	const later = await open();
	const read = await later.key("BACKUP_KEY", { create: true });
	expect(created && read?.equals(created)).toBe(true);
	await expect(later.key("VAULT", { create: true })).rejects.toThrow(
		"already use",
	);
	values.set(entry, "damaged");
	await expect(later.key("BACKUP_KEY", { create: true })).rejects.toThrow(
		entry,
	);
	expect(values.get(entry)).toBe("damaged");
	unreachable = true;
	await expect(later.key("BACKUP_KEY", { create: true })).rejects.toThrow(
		"did not answer",
	);
	expect(values.get(entry)).toBe("damaged");
});

it("replaces a key when asked, so that nothing it sealed opens again", async () => {
	const maintenance = await open();
	const replace = (name: string) =>
		maintenance.key(name, { create: false, replace: true });
	expect(await replace("EXPORT_KEY")).toBeUndefined();
	expect(values.size).toBe(0);
	const first = await maintenance.key("EXPORT_KEY", { create: true });
	const other = await maintenance.key("BACKUP_KEY", { create: true });

	const second = await replace("EXPORT_KEY");

	expect(first && second?.equals(first)).toBe(false);
	const read = async (name: string) => maintenance.key(name, { create: false });
	expect(second && (await read("EXPORT_KEY"))?.equals(second)).toBe(true);
	expect(other && (await read("BACKUP_KEY"))?.equals(other)).toBe(true);
	for (const reserved of ["VAULT", "ACTIVE_COPY"])
		await expect(replace(reserved)).rejects.toThrow("already use");

	ignoreWrites = true;
	await expect(replace("EXPORT_KEY")).rejects.toThrow("did not confirm");
});

it("keeps a start or stop of the same Bindle waiting until maintenance ends", async () => {
	const maintenance = await open();
	const steps: string[] = [];
	let stopping: Promise<unknown> | undefined;
	await maintenance.exclusive(async () => {
		stopping = stopInterruptedLocalStart(projectDir, hoboHome, async () => {
			steps.push("stopped");
			return true;
		});
		await new Promise((resolve) => setTimeout(resolve, 100));
		steps.push("maintained");
	});
	await stopping;
	expect(steps).toEqual(["maintained", "stopped"]);
});

it("reads the approval again after a new deployment is approved", async () => {
	const maintenance = await open();
	expect(await maintenance.approved()).toMatchObject({
		composeSha256: sha256(compose),
		services: { web: {} },
	});
	const next = `${compose}\n`;
	await writeFile(join(projectDir, "local.compose.json"), next);
	await expect(maintenance.approved()).rejects.toThrow(
		"differs from the approved Bindle",
	);
	const path = join(hoboHome, "local-containers", `${id}.json`);
	const approval = await readFile(path, "utf8");
	await writeFile(path, approval.replace(sha256(compose), sha256(next)));
	expect(await maintenance.approved()).toMatchObject({
		composeSha256: sha256(next),
	});
});

it("keeps the reason for a failed sign-in when signing out also fails", async () => {
	session.establish.mockRejectedValueOnce(new Error("sign-in failed"));
	session.close.mockRejectedValueOnce(new Error("sign-out failed"));
	await expect(open()).rejects.toThrow("sign-in failed");
});

it("signs out and refuses when the owner session or approved services are not usable", async () => {
	session.establish.mockResolvedValueOnce({ status: "none" } as never);
	await expect(open()).rejects.toThrow("Sign in to the CD owner store");
	expect(session.close).toHaveBeenCalledOnce();
	await writeFile(join(projectDir, "local.compose.json"), `${compose}\n`);
	await expect(open()).rejects.toThrow("differs from the approved Bindle");
	expect(session.establish).toHaveBeenCalledOnce();
});

it("closes backups and restores to an account that does not own the deployment", async () => {
	const signIn = (subject: string) =>
		persistSession(projectDir, createFixtureSession({ subject }));
	const refused = "belongs to a different principal";
	await signIn("alice");
	await holdLocalDeployment(projectDir);
	const maintenance = await open();
	const reference = maintenance.keyReference("BACKUP_KEY");
	const created = await maintenance.key("BACKUP_KEY", { create: true });
	const read = await maintenance.savedKey(reference, "BACKUP_KEY");
	expect(created && read?.equals(created)).toBe(true);
	const saved = new Map(values);
	session.establish.mockClear();

	await signIn("bob");
	await expect(open()).rejects.toThrow(refused);
	expect(session.establish).not.toHaveBeenCalled();
	const operation = vi.fn(async () => undefined);
	await expect(maintenance.exclusive(operation)).rejects.toThrow(refused);
	await expect(maintenance.approved()).rejects.toThrow(refused);
	for (const name of ["BACKUP_KEY", "OTHER_KEY"])
		await expect(maintenance.key(name, { create: true })).rejects.toThrow(
			refused,
		);
	await expect(maintenance.savedKey(reference, "BACKUP_KEY")).rejects.toThrow(
		refused,
	);
	await expect(
		maintenance.restore({ source: reference, secrets: {}, load: operation }),
	).rejects.toThrow(refused);
	expect(operation).not.toHaveBeenCalled();
	expect(values).toEqual(saved);

	await signIn("alice");
	await claimLocalDeployment(projectDir, "bob", true, async () => false);
	await maintenance.exclusive(operation);
	await signIn("bob");
	await claimLocalDeployment(projectDir, "bob", true, async () => false);
	await expect(open()).resolves.toMatchObject({ id });
	await signIn("alice");
	await expect(maintenance.exclusive(operation)).rejects.toThrow(refused);
	expect(operation).toHaveBeenCalledOnce();
});
