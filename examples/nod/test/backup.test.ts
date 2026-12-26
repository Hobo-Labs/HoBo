import { createHash, createSecretKey, randomBytes } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { LocalContainerMaintenance } from "@hobo/cli/local-container-maintenance";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { keepBackingUp, openNodBackups } from "../src/backup.mts";
import { completeMarker } from "../src/backup-archive.mts";
import {
	type BackupDestination,
	backupDestination,
	directoryDestination,
} from "../src/backup-destination.mts";
import { BackupFailure } from "../src/backup-failure.mts";
import { type BackupHost, backupHost } from "../src/backup-host.mts";
import { refuseOverrides, services } from "../src/backup-installation.mts";
import { openBackupJournal } from "../src/backup-journal.mts";
import { nodRelease } from "../src/release.ts";
import { approvedCompose } from "./support/approved-compose.ts";

const projectDir = resolve(import.meta.dirname, "..");
const projectName = `hobo-${"c".repeat(20)}`;
const id = "c".repeat(64);
const image = `sha256:${"b".repeat(64)}`;
const secrets = {
	NOD_AUTH_TOKEN: "1".repeat(64),
	NOD_VAULT_KEY: "2".repeat(64),
	NOD_POSTGRES_PASSWORD: "3".repeat(64),
};
const conversation = "invented conversation about marigolds";
const hour = 3_600_000;

function openWorld() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "nod-backup-")));
	const home = join(root, "home");
	mkdirSync(home, { mode: 0o700 });
	const compose = approvedCompose(projectDir);
	const template: Record<string, string> = compose.services.server.environment;
	const state = {
		running: new Set<string>(services),
		environment: Object.fromEntries(
			Object.entries(template).map(([name, value]) => [
				name,
				value.replace(/\$\{([A-Z0-9_]+)\}/gu, (_all, variable: string) =>
					variable === "COMPOSE_PROJECT_NAME"
						? projectName
						: secrets[variable as keyof typeof secrets],
				),
			]),
		) as Record<string, string>,
		unfinished: 0,
		at: 1_767_000_000_000,
		pauses: 0,
		script: "completes" as "completes" | "disk-full" | "no-marker" | "killed",
		said: [] as string[],
		compose: "",
		restarting: "",
	};
	const list = (environment: Record<string, string>) =>
		JSON.stringify(
			Object.entries(environment).map(([name, value]) => `${name}=${value}`),
		);
	const host: BackupHost = {
		async docker(command, ...args) {
			const target = args.at(-1) ?? "";
			if (command === "ps") return services.join("\n");
			if (command === "image") return list({ PATH: "/usr/bin" });
			if (command === "exec") return String(state.unfinished);
			if (command === "start") state.running.add(target);
			else if (command === "stop") state.running.delete(target);
			else if (args.includes("{{json .Config.Env}}"))
				return list({ PATH: "/usr/bin", ...state.environment });
			else
				return services
					.map((service) => {
						const up = state.running.has(service);
						const healthy =
							!state.pauses ||
							(service === "ingress" && state.running.has("server")) ||
							(service === "runtime" &&
								state.running.has("browser") &&
								state.running.has("workspace")) ||
							!["ingress", "runtime"].includes(service);
						return [
							service,
							service,
							image,
							up
								? state.restarting === service
									? "restarting"
									: "running"
								: "exited",
							up ? (healthy ? "healthy" : "unhealthy") : "",
							service === "server" ? "server-data " : "",
						].join("\t");
					})
					.join("\n");
			return "";
		},
		feed: async () => "",
		measure: async () => "10\t/data",
		async script([path = "", staged = ""], errorsTo) {
			state.pauses += 1;
			state.restarting = "";
			state.compose = readFileSync(join(path, "..", "compose.yaml"), "utf8");
			for (const service of ["server", "browser", "workspace"])
				state.running.delete(service);
			if (state.script === "killed") throw new Error("killed");
			mkdirSync(staged, { mode: 0o700 });
			for (const name of [
				"postgres.dump",
				"server-data.tar.gz",
				"workspace-data.tar.gz",
				"workspace-tools.tar.gz",
				"browser-data.tar.gz",
			])
				writeFileSync(join(staged, name), `${conversation} ${name}`);
			writeFileSync(join(staged, "source-commit"), `${nodRelease.revision}\n`);
			if (state.script === "completes")
				writeFileSync(join(staged, "complete"), completeMarker);
			writeFileSync(
				errorsTo,
				state.script === "disk-full"
					? `${conversation}: No space left on device`
					: "",
			);
			return {
				pid: undefined,
				finished: sleep(300, state.script === "disk-full" ? 1 : 0),
			};
		},
		commandLine: async () => "",
	};
	const key = createSecretKey(randomBytes(32));
	const script = join(root, "backup.sh");
	const scriptBytes = "synthetic backup command\n";
	writeFileSync(script, scriptBytes, { mode: 0o644 });
	const maintenance = async (): Promise<LocalContainerMaintenance> => ({
		id,
		projectName,
		approved: async () => ({
			composeSha256: "d".repeat(64),
			images: Object.fromEntries(services.map((name) => [name, image])),
			services: compose.services,
		}),
		keyReference: (name) => `owner://HOBO_CCCCCCCCCCCCCCCC_${name}`,
		key: async () => key,
		savedKey: async () => key,
		unfinishedRestore: () => false,
		restore: ({ load }) => load(),
		exclusive: (operation) => operation(),
		close: async () => undefined,
	});
	const open = (options: Partial<Parameters<typeof openNodBackups>[0]> = {}) =>
		openNodBackups({
			projectDir,
			home,
			script,
			scriptAsset: {
				name: "backup.sh",
				bytes: scriptBytes.length,
				sha256: createHash("sha256").update(scriptBytes).digest("hex"),
				url: "https://example.com/backup.sh",
			},
			retain: 2,
			waitMs: 0,
			signal: new AbortController().signal,
			now: () => state.at,
			host,
			reachable: async () => state.running.has("server"),
			say: (line) => state.said.push(line),
			free: async () => Number.MAX_SAFE_INTEGER,
			openMaintenance: maintenance,
			...options,
		});
	return { root, home, state, open, maintenance };
}

let world: ReturnType<typeof openWorld>;
beforeEach(() => {
	world = openWorld();
});
afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(world.root, { recursive: true, force: true });
});

async function backUp(options: Parameters<typeof world.open>[0] = {}) {
	const backups = await world.open(options);
	try {
		return { ...(await backups.run()), report: await backups.report() };
	} finally {
		await backups.close();
	}
}

function written(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		return entry.isDirectory() ? written(path) : [path];
	});
}
const archives = () => {
	const directory = join(world.home, "backups", "nod", id, "archives");
	return readdirSync(directory).map((name) => join(directory, name));
};
const otherDisk = () => directoryDestination(join(world.root, "other"));

it("keeps the whole installation unreadable and brings back the same services", async () => {
	world.state.running.delete("browser");
	const before = [...world.state.running].sort();

	const { report } = await backUp();

	expect([...world.state.running].sort()).toEqual(before);
	expect(world.state.compose).toContain("nod-server:");
	expect(world.state.compose).not.toContain("depends_on");
	expect(report.lastBackup).toMatchObject({
		bytes: statSync(archives()[0] ?? "").size,
		capturedAtMs: world.state.at,
		retain: 2,
		kept: 1,
		nextDueAtMs: null,
	});
	expect(report.lastBackup?.downtimeMs).toBeGreaterThan(0);
	expect(report.lastRestore).toBeUndefined();
	const found = [
		...written(world.home).map((path) => readFileSync(path, "latin1")),
		...world.state.said,
	].join("\n");
	for (const text of [conversation, ...Object.values(secrets)])
		expect(found).not.toContain(text);
});

it.each(["server", "browser"])(
	"does not wait for health that a stopped %s takes away",
	async (stopped) => {
		world.state.running.delete(stopped);
		world.state.restarting = "inference";
		const before = [...world.state.running].sort();
		const { report } = await backUp();
		expect([...world.state.running].sort()).toEqual(before);
		expect(report.lastFailure).toBeUndefined();
	},
);

it("stops the current command of the backup script and lets it clean up", async () => {
	const script = join(world.root, "slow.sh");
	const cleaned = join(world.root, "cleaned");
	writeFileSync(
		script,
		`trap 'echo yes > ${cleaned}; exit 143' TERM\nsleep 60\necho no > ${cleaned}\n`,
	);
	const stop = new AbortController();
	const { finished } = await backupHost(world.home).script(
		[script],
		join(world.root, "slow-errors"),
		stop.signal,
	);
	await sleep(300);
	stop.abort();
	expect(await finished).toBe(143);
	expect(readFileSync(cleaned, "utf8")).toBe("yes\n");
});

it("lets a service that is stopping finish when the owner interrupts", async () => {
	const script = join(world.root, "stopping.sh");
	const stopped = join(world.root, "stopped");
	writeFileSync(
		script,
		`trap 'exit 143' TERM\nsh -c 'sleep 1; echo yes > ${stopped}' stop\nsleep 60\n`,
	);
	const stop = new AbortController();
	const { finished } = await backupHost(world.home).script(
		[script],
		join(world.root, "stopping-errors"),
		stop.signal,
	);
	await sleep(300);
	stop.abort();
	expect(await finished).toBe(143);
	expect(readFileSync(stopped, "utf8")).toBe("yes\n");
});

it("keeps an archive whose record disappears while no backup is due", async () => {
	const intervalMs = 24 * hour;
	await backUp({ intervalMs });
	world.state.at += intervalMs;
	await backUp({ intervalMs });
	const kept = archives();
	await backUp({ intervalMs });
	const [oldest = ""] = written(
		join(world.home, "backups", "nod", id, "points"),
	)
		.filter((path) => path.endsWith(".hbk"))
		.sort();
	await rm(oldest);
	await backUp({ intervalMs });
	expect(archives()).toEqual(kept);
});

it("creates a key only for a first backup", async () => {
	let created = 0;
	const real = await world.maintenance();
	const openMaintenance = async () => ({
		...real,
		key: async (_name: string, { create }: { readonly create: boolean }) => {
			if (!create) return undefined;
			created += 1;
			return createSecretKey(randomBytes(32));
		},
	});
	const refused = { reason: "key" };
	await expect(
		world.open({ openMaintenance, createKey: false }),
	).rejects.toMatchObject(refused);
	const destination = otherDisk();
	await destination.prepare();
	const copy = `nod-${id.slice(0, 16)}-1.nod`;
	await destination.write(
		copy,
		Readable.from(["x"]),
		new AbortController().signal,
	);
	await expect(
		world.open({ openMaintenance, destination }),
	).rejects.toMatchObject(refused);
	expect(created).toBe(0);
	await (await world.open({ openMaintenance })).close();
	expect(created).toBe(1);
});

it("gives up on another computer that hangs or when the owner stops", async () => {
	const bin = join(world.root, "bin");
	mkdirSync(bin);
	writeFileSync(join(bin, "ssh"), "#!/bin/sh\nexec sleep 60\n", {
		mode: 0o755,
	});
	vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
	const address = "ssh://owner@nas.example.com/backups/nod";
	const hung = await backupDestination(address, true, world.home, {
		idleMs: 200,
	});
	await expect(hung.prepare()).rejects.toThrow("stopped answering");
	await expect(Readable.from(hung.read("a.nod")).toArray()).rejects.toThrow(
		"stopped answering",
	);
	const stop = new AbortController();
	const stopped = await backupDestination(address, true, world.home, {
		signal: stop.signal,
	});
	const listing = stopped.list();
	stop.abort();
	await expect(listing).rejects.toThrow("aborted");
});

it("names a backup from the future and does not pause Nod", async () => {
	await backUp();
	world.state.at -= hour;
	await expect(backUp()).rejects.toMatchObject({
		reason: "clock",
		message: expect.stringContaining(`-${world.state.at + hour}.hbk`),
	});
	expect(world.state.pauses).toBe(1);
});

it("finishes a deletion that was cut off, and nothing else", async () => {
	await backUp({ retain: 1 });
	const [old = ""] = archives();
	const bytes = readFileSync(old);
	const point = world.state.at;
	world.state.at += hour;
	await backUp({ retain: 1 });
	writeFileSync(old, bytes);
	writeFileSync(
		join(world.home, "backups", "nod", id, "recorded"),
		`${point} ${basename(old)}\n`,
	);
	world.state.at += hour;
	await backUp({ retain: 3 });
	expect(archives()).toHaveLength(2);
	expect(archives()).not.toContain(old);
});

it.each(["disk-full", "no-marker", "killed"] as const)(
	"keeps the last good backup and the services when the copy ends as %s",
	async (script) => {
		await backUp();
		const kept = archives();
		world.state.at += hour;
		world.state.script = script;
		world.state.running.delete("workspace");
		const before = [...world.state.running].sort();

		const backups = await world.open();
		const reason = script === "disk-full" ? "disk-full" : expect.any(String);
		await expect(backups.run()).rejects.toMatchObject({
			reason,
			pausedNod: true,
		});
		const report = await backups.report();
		const checked = await backups.verify();
		await backups.close();

		expect([...world.state.running].sort()).toEqual(before);
		expect(archives()).toEqual(kept);
		expect(checked.map(({ intact }) => intact)).toEqual([true]);
		expect(report.interrupted).toBeUndefined();
		expect(report.lastFailure).toMatchObject({ failedAtMs: world.state.at });
	},
);

it("does not pause Nod when it is busy or the disk is too small", async () => {
	world.state.unfinished = 1;
	await expect(backUp()).rejects.toMatchObject({ reason: "busy" });
	world.state.unfinished = 0;
	await expect(backUp({ free: async () => 1024 })).rejects.toMatchObject({
		reason: "disk-full",
		pausedNod: false,
	});
	expect(world.state.pauses).toBe(0);
});

it("refuses an external database and other settings by name only", async () => {
	expect(() => refuseOverrides(["PATH", "DATABASE_URL"])).toThrow(
		"Unset DATABASE_URL first",
	);
	const external = "postgresql://owner:invented@db.example.com/nod";
	world.state.environment.DATABASE_URL = external;
	world.state.environment.NOD_EXTRA = "changed";
	const failure = await backUp().catch((error: Error) => error);
	expect(failure).toMatchObject({ reason: "changed" });
	expect(String(failure)).toContain("DATABASE_URL, NOD_EXTRA");
	expect(String(failure)).not.toContain("invented");
	expect(world.state.pauses).toBe(0);
});

it("backs up on schedule and keeps only the newest backups", async () => {
	const intervalMs = 24 * hour;
	const first = world.state.at;
	const { report } = await backUp({ intervalMs });
	expect(report.lastBackup?.nextDueAtMs).toBe(first + intervalMs);

	world.state.at += hour;
	expect((await backUp({ intervalMs })).due).toBe(first + intervalMs);
	expect(world.state.pauses).toBe(1);

	for (let day = 1; day <= 2; day++) {
		world.state.at = first + day * intervalMs;
		await backUp({ intervalMs });
	}
	expect(world.state.pauses).toBe(3);
	expect(archives()).toHaveLength(2);
});

it("keeps the schedule going after a failed backup", async () => {
	const stop = new AbortController();
	const waits: number[] = [];
	let runs = 0;
	await keepBackingUp(
		{
			run: async () => {
				runs += 1;
				if (runs <= 3)
					throw Object.assign(new BackupFailure("capture", "No copy."), {
						pausedNod: true,
					});
				if (runs === 4) throw new BackupFailure("disk-full", "Not paused.");
				return { due: hour, copied: true };
			},
		},
		stop.signal,
		{
			now: () => 0,
			say: () => undefined,
			wait: async (ms) => {
				waits.push(ms);
				if (waits.length === 5) stop.abort();
			},
		},
	);
	expect(waits).toEqual([hour / 4, hour / 2, hour, hour / 4, hour]);
});

it("starts the services that a killed backup left stopped", async () => {
	const directory = join(world.home, "backups", "nod", id, "journal");
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const journal = openBackupJournal(directory, () => world.state.at);
	await journal.record({
		type: "nod.BackupStarted",
		data: {
			startedAtMs: world.state.at,
			runningServices: services.filter((name) => name !== "browser"),
		},
	});
	journal.close();
	world.state.running = new Set(["postgres", "runtime"]);
	world.state.at += hour;

	const { report } = await backUp();

	expect([...world.state.running].sort()).toEqual(
		services.filter((name) => name !== "browser").sort(),
	);
	expect(report.interrupted).toBeUndefined();
	expect(report.lastBackup).toBeDefined();
});

it("keeps the local backup when an upload is cut off, then finishes it", async () => {
	const real = otherDisk();
	const interrupted: BackupDestination = {
		...real,
		async write(name, source, signal) {
			const [first] = await Readable.from(source).take(1).toArray();
			await real.write(name, Readable.from([first.subarray(0, 100)]), signal);
			throw new Error("The other computer went away.");
		},
	};
	const failed = await backUp({ destination: interrupted });
	expect(failed.copied).toBe(false);
	expect(failed.report.lastCopy).toBeUndefined();
	expect(failed.report.lastCopyFailure).toMatchObject({
		reason: "destination",
	});
	expect(await real.list()).toEqual([]);
	expect(archives()).toHaveLength(1);

	const backups = await world.open({ destination: real, intervalMs: hour });
	expect(await backups.run()).toEqual({
		due: world.state.at + hour,
		copied: true,
	});
	expect((await backups.report()).lastCopy).toMatchObject({
		place: "directory",
	});
	expect((await backups.verify()).map(({ intact }) => intact)).toEqual([
		true,
		true,
	]);
	await backups.close();
	const other = join(world.root, "other");
	expect(statSync(other).mode & 0o777).toBe(0o700);
	for (const path of written(other))
		expect(statSync(path).mode & 0o777).toBe(0o600);
});

it("refuses a stored copy that comes back altered", async () => {
	const real = otherDisk();
	const altered: BackupDestination = {
		...real,
		async *read(name) {
			for await (const part of real.read(name)) {
				const bytes = Buffer.from(part);
				bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 1;
				yield bytes;
			}
		},
	};
	const { copied, report } = await backUp({ destination: altered });
	expect(copied).toBe(false);
	expect(report.lastCopyFailure).toMatchObject({ reason: "unverified" });
	expect(await real.list()).toEqual([]);
});

it("names damaged backups, keeps them and can still make a new one", async () => {
	await backUp();
	world.state.at += hour;
	await backUp();
	const newest = archives().sort().at(-1) ?? "";
	const bytes = readFileSync(newest);
	bytes[bytes.length >> 1] = (bytes[bytes.length >> 1] ?? 0) ^ 1;
	writeFileSync(newest, bytes);

	const [oldest = ""] = written(
		join(world.home, "backups", "nod", id, "points"),
	)
		.filter((path) => path.endsWith(".hbk"))
		.sort();
	writeFileSync(oldest, "damaged record");

	const backups = await world.open();
	expect((await backups.verify()).map(({ intact }) => intact)).toEqual([
		false,
		false,
		true,
	]);
	await backups.close();
	world.state.at += hour;
	const { report } = await backUp({ retain: 3 });
	expect(report.lastBackup?.capturedAtMs).toBe(world.state.at);
	expect(archives()).toHaveLength(3);
});

it("asks before it sends a backup to another computer", async () => {
	await expect(
		backupDestination(
			"ssh://owner@nas.example.com/backups/nod",
			false,
			world.home,
		),
	).rejects.toThrow("--external-store");
	for (const address of [
		"ssh://-oProxyCommand=x/backups",
		"ssh://nas/back ups",
		"ssh://nas/backups;id",
		"ssh://nas/a/../b",
	])
		await expect(backupDestination(address, true, world.home)).rejects.toThrow(
			"ssh://",
		);
});

it("refuses another place that turns out to be the same disk", async () => {
	const place = join(world.root, "not-mounted", "nod");
	await expect(backupDestination(place, true, world.home)).rejects.toThrow(
		"same disk and file system",
	);
	const other = await backupDestination(place, true, world.home, {
		diskOf: async (path) => (path === world.home ? 1 : 2),
	});
	expect(other.place).toBe("directory");
});

it("keeps the chosen number of backups when a later command does not name it", async () => {
	for (let run = 0; run < 3; run++) {
		await backUp({ retain: 3 });
		world.state.at += hour;
	}
	const { report } = await backUp({ retain: undefined });
	expect(report.lastBackup).toMatchObject({ retain: 3, kept: 3 });
});

it("copies the newest backup to a place that does not have it yet", async () => {
	const intervalMs = 24 * hour;
	await backUp({ intervalMs, destination: otherDisk() });
	const second = directoryDestination(join(world.root, "second"));
	expect(await backUp({ intervalMs, destination: second })).toMatchObject({
		copied: true,
		due: world.state.at + intervalMs,
	});
	expect(await second.list()).toHaveLength(1);
});

it("keeps an archive that was put back without its record", async () => {
	await backUp();
	const kept = archives();
	await rm(join(world.home, "backups", "nod", id, "points"), {
		recursive: true,
	});
	world.state.unfinished = 1;
	await expect(backUp()).rejects.toMatchObject({ reason: "busy" });
	expect(archives()).toEqual(kept);

	const backups = await world.open();
	expect(await backups.verify()).toEqual([
		{ name: expect.stringContaining("without a record"), intact: true },
	]);
	await backups.close();
	world.state.unfinished = 0;
	await backUp({ retain: 1 });
	expect(archives()).toHaveLength(2);
});

it("does not pass a check while the other place lacks the newest backup", async () => {
	await backUp();
	const backups = await world.open({ destination: otherDisk() });
	const checked = await backups.verify();
	await backups.close();
	expect(checked.map(({ intact }) => intact)).toEqual([true, false]);
	await backUp({ destination: otherDisk() });
	const unreachable = await world.open({
		destination: {
			...otherDisk(),
			list: () => Promise.reject(new Error("The other computer is off.")),
		},
	});
	expect((await unreachable.verify()).at(-1)?.intact).toBe(false);
	await unreachable.close();
});

it("stops copying to a disk that was unmounted later", async () => {
	let mounted = true;
	const destination = await backupDestination(
		join(world.root, "disk", "nod"),
		true,
		world.home,
		{ diskOf: async (path) => (path === world.home || !mounted ? 1 : 2) },
	);
	mounted = false;
	const { copied } = await backUp({ destination });
	expect(copied).toBe(false);
	expect(readdirSync(world.root)).not.toContain("disk");
});
