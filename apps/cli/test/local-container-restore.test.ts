import { createHash, randomBytes } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeProjectResources } from "../src/local-container-engine.js";
import { openLocalContainerMaintenance } from "../src/local-container-maintenance.js";
import { resolveLocalContainerSecrets } from "../src/local-containers.js";
import { OwnerCredentialUnavailable } from "../src/owner-store-session.js";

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
const saved = {
	ACCESS: randomBytes(32).toString("hex"),
	VAULT: randomBytes(32).toString("base64"),
};

let root: string;
const values = new Map<string, string>();
const volumes = new Set<string>();
const write = vi.fn(async (name: string, value: string) => {
	values.set(name, value);
});
const entries = {
	read: async (name: string) => values.get(name),
	lookup: vi.fn(async (name: string) => values.get(name)),
	write,
};
const resolve = vi.fn(async (ref: string) => {
	const token = values.get(ref.slice("owner://".length));
	if (!token) throw new OwnerCredentialUnavailable(ref, "not-in-store");
	return { token };
});
const session = {
	establish: async () => ({ status: "established" }) as never,
	credentials: () => ({ resolve }),
	entries: () => entries,
	close: async () => undefined,
};
const engine = {
	installed: vi.fn(async (name: string) => volumes.has(name)),
	remove: vi.fn(async (name: string) => {
		volumes.delete(name);
	}),
};

async function installation(host: string, project = "nod") {
	const projectDir = join(root, host, project);
	const hoboHome = join(root, host, "home");
	const approvals = join(hoboHome, "local-containers");
	await mkdir(projectDir, { recursive: true });
	await mkdir(approvals, { recursive: true, mode: 0o700 });
	await writeFile(join(projectDir, "local.compose.json"), compose);
	const id = sha256(projectDir);
	const policy = JSON.stringify({
		schemaVersion: "hobo.local-containers/v1",
		projectDir,
		composeSha256: sha256(compose),
		images: { web: `sha256:${sha256("web")}` },
		assets: {},
		files: {},
		secrets: { ACCESS: "hex", VAULT: "base64" },
		accessSecret: "ACCESS",
	});
	await writeFile(join(approvals, `${id}.json`), policy, { mode: 0o600 });
	const maintenance = await openLocalContainerMaintenance({
		projectDir,
		hoboHome,
		openSession: () => session,
		engine,
	});
	const entry = (name: string) =>
		`HOBO_${id.slice(0, 16).toUpperCase()}_${name}`;
	return {
		maintenance,
		entry,
		projectName: maintenance.projectName,
		files: () => readdir(approvals),
		marker: join(approvals, `${id}.restoring`),
		start: async () => {
			await using resolved = await resolveLocalContainerSecrets(
				{
					projectDir,
					hoboHome,
					digest: `sha256:${sha256(policy)}`,
					ownerEntries: entries,
				},
				engine.installed,
			);
			return resolved.secrets;
		},
	};
}

type Installation = Awaited<ReturnType<typeof installation>>;

function restore(
	target: Installation,
	source: Installation,
	load: () => Promise<void> = async () => undefined,
	secrets: Readonly<Record<string, string>> = saved,
) {
	return target.maintenance.restore({
		source: source.maintenance.keyReference("BACKUP_KEY"),
		secrets,
		load: async () => {
			volumes.add(target.projectName);
			await load();
		},
	});
}

beforeEach(async () => {
	values.clear();
	volumes.clear();
	vi.clearAllMocks();
	root = await realpath(await mkdtemp(join(tmpdir(), "hobo-restore-")));
});
afterEach(() => rm(root, { recursive: true, force: true }));

it("restores the saved keys, renews access and lets only the newest copy start", async () => {
	const original = await installation("old");
	values.set(original.entry("ACCESS"), saved.ACCESS);
	values.set(original.entry("VAULT"), saved.VAULT);
	volumes.add(original.projectName);
	expect(await original.start()).toEqual(saved);

	const first = await installation("first");
	const setup = first.marker.replace(/restoring$/u, "setup.json");
	await writeFile(setup, '["data"]');
	await restore(first, original);
	expect(await first.files()).not.toContain(basename(setup));
	const started = await first.start();
	expect(started.VAULT).toBe(saved.VAULT);
	expect(started.ACCESS).toMatch(/^[0-9a-f]{64}$/u);
	expect(started.ACCESS).not.toBe(saved.ACCESS);
	const fence = original.entry("ACTIVE_COPY");
	const elsewhere = { status: "restored_elsewhere", entries: [fence] };
	await expect(original.start()).rejects.toMatchObject(elsewhere);

	const second = await installation("second");
	await restore(second, first);
	await second.start();
	await expect(first.start()).rejects.toMatchObject(elsewhere);

	const third = await installation("third");
	await restore(third, original);
	await third.start();
	await expect(second.start()).rejects.toMatchObject(elsewhere);
	await expect(original.start()).rejects.toMatchObject(elsewhere);

	values.delete(fence);
	await expect(third.start()).rejects.toMatchObject(elsewhere);
	expect(await original.start()).toEqual(saved);
});

it("refuses an occupied target, another installation's key and unusable saved keys before loading", async () => {
	const original = await installation("old");
	const target = await installation("new");
	const load = vi.fn(async () => undefined);
	volumes.add(target.projectName);
	await expect(restore(target, original, load)).rejects.toThrow(
		"already has containers or data volumes",
	);
	expect(volumes).toContain(target.projectName);
	volumes.clear();
	const other = randomBytes(32).toString("base64");
	values.set(target.entry("VAULT"), other);
	await expect(restore(target, original, load)).rejects.toThrow(
		target.entry("VAULT"),
	);
	values.clear();
	for (const secrets of [{}, { ...saved, VAULT: "x" }])
		await expect(restore(target, original, load, secrets)).rejects.toThrow(
			"no usable value for VAULT",
		);
	expect(load).not.toHaveBeenCalled();
	expect(engine.remove).not.toHaveBeenCalled();
	expect(write).not.toHaveBeenCalled();
	expect(await target.files()).not.toContain(target.marker.split("/").at(-1));
});

it("starts nothing after an interrupted restore, then replaces what it left", async () => {
	const original = await installation("old");
	const target = await installation("new");
	const failed = restore(target, original, async () => {
		expect(await readFile(target.marker, "utf8")).toBe("");
		engine.remove.mockRejectedValueOnce(new Error("engine stopped"));
		throw new Error("load stopped");
	});
	await expect(failed).rejects.toThrow("load stopped");
	await expect(target.start()).rejects.toMatchObject({
		status: "restore_unfinished",
	});
	expect(target.maintenance.unfinishedRestore()).toBe(true);
	expect(volumes).toContain(target.projectName);
	expect(write).not.toHaveBeenCalled();

	engine.remove.mockClear();
	await restore(target, original);
	expect(engine.remove).toHaveBeenCalledExactlyOnceWith(target.projectName);
	expect(target.maintenance.unfinishedRestore()).toBe(false);
	expect((await target.start()).VAULT).toBe(saved.VAULT);
});

it("removes its own volumes when the load fails", async () => {
	const original = await installation("old");
	const target = await installation("new");
	await expect(
		restore(target, original, async () => {
			throw new Error("load stopped");
		}),
	).rejects.toThrow("load stopped");
	expect(volumes.size).toBe(0);
	expect(target.maintenance.unfinishedRestore()).toBe(false);
	await restore(target, original);
	await target.start();
});

it.each(["VAULT", "ACTIVE_COPY"])(
	"keeps the loaded data and starts nothing until %s is confirmed",
	async (name) => {
		const original = await installation("old");
		const target = await installation("new");
		const lost = original.entry(name).split("_").slice(2).join("_");
		write.mockImplementation(async (entry, value) => {
			if (!entry.endsWith(lost)) values.set(entry, value);
		});
		await expect(restore(target, original)).rejects.toThrow("did not confirm");
		expect(volumes).toContain(target.projectName);
		const unfinished = { status: "restore_unfinished" };
		await expect(target.start()).rejects.toMatchObject(unfinished);

		write.mockImplementation(async (entry, value) => {
			values.set(entry, value);
		});
		await expect(
			restore(target, original, async () => {
				throw new Error("load stopped");
			}),
		).rejects.toThrow("load stopped");
		await expect(target.start()).rejects.toMatchObject(unfinished);
		await restore(target, original);
		await target.start();
	},
);

it("does not take an unreadable owner store for a missing entry", async () => {
	const original = await installation("old");
	const target = await installation("new");
	const load = vi.fn(async () => undefined);
	const unavailable = new OwnerCredentialUnavailable("", "store-unavailable");
	resolve.mockRejectedValueOnce(unavailable);
	await expect(restore(target, original, load)).rejects.toBe(unavailable);
	expect(load).not.toHaveBeenCalled();
	await restore(target, original);
	entries.lookup.mockRejectedValueOnce(unavailable);
	await expect(original.start()).rejects.toBe(unavailable);
});

it("reads the backup key of another installation by its reference only", async () => {
	const original = await installation("old");
	const { maintenance } = await installation("new");
	const reference = original.maintenance.keyReference("BACKUP_KEY");
	expect(await maintenance.savedKey(reference, "BACKUP_KEY")).toBeUndefined();
	const key = await original.maintenance.key("BACKUP_KEY", { create: true });
	const read = await maintenance.savedKey(reference, "BACKUP_KEY");
	expect(key && read?.equals(key)).toBe(true);
	for (const [refused, name] of [
		[`owner://${original.entry("VAULT")}`, "BACKUP_KEY"],
		[`owner://${original.entry("VAULT")}`, "VAULT"],
		["owner://CLOUD_TOKEN", "CLOUD_TOKEN"],
	] as const)
		await expect(maintenance.savedKey(refused, name)).rejects.toThrow();
});

it("removes only the containers, networks and volumes of one project", async () => {
	const lists = new Map([
		["ps", "c1\nc2"],
		["network", "n1"],
		["volume", "hobo-1_data"],
	]);
	const run = vi.fn(async (args: readonly string[]) =>
		args.includes("--filter") ? (lists.get(args[0] ?? "") ?? "") : "",
	);
	await removeProjectResources("hobo-1", run);
	const calls = run.mock.calls.map(([args]) => args.join(" "));
	expect(calls).toEqual([
		"ps --all --quiet --filter label=com.docker.compose.project=hobo-1",
		"rm --force c1 c2",
		"network ls --quiet --filter name=^hobo-1_",
		"network rm n1",
		"volume ls --quiet --filter name=^hobo-1_",
		"volume rm hobo-1_data",
	]);
});
