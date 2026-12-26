import { createHash, createSecretKey, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { LocalContainerMaintenance } from "@hobo/cli/local-container-maintenance";
import { constantTimeEqual } from "@hobo/core/constant-time";
import { afterEach, beforeEach, expect, it } from "vitest";

import { parseBackupManifest } from "../src/_generated/cue/nod_backup/parse.js";
import { type NodBackups, nodBackupJournal } from "../src/backup.mts";
import type { BackupHost } from "../src/backup-host.mts";
import { services } from "../src/backup-installation.mts";
import { type BackupEvent, openBackupJournal } from "../src/backup-journal.mts";
import { copyProject, pinnedRevisionOf } from "../src/project-folder.mts";
import { releaseOf, releases } from "../src/release.ts";
import {
	approvalOf,
	type Deployment,
	describeUpgrades,
	type UpgradeOptions,
	upgradeNod,
	withUpgrades,
} from "../src/upgrade.mts";
import { readUpgradeReport } from "../src/upgrade-journal.mts";
import {
	forbidOlderRevision,
	requireUpgradedRevision,
} from "../src/upgraded-revision.mts";
import { approvedCompose } from "./support/approved-compose.ts";

const source = resolve(import.meta.dirname, "..");
const [from = "", to = ""] = releases.map(({ revision }) => revision);
const day = 86_400_000;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const digest = (text: string) => `sha256:${sha(text)}`;
const shared = digest("shared");
const imagesAt = (revision: string) => ({
	server: digest(`server ${revision}`),
	workspace: digest(`workspace ${revision}`),
	browser: digest(`browser ${revision}`),
});

interface Installation {
	readonly token: string;
	readonly running: Set<string>;
	exists: boolean;
	revision: string;
	schema: string;
}

function openWorld() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "nod-upgrade-")));
	const home = join(root, "home");
	mkdirSync(join(home, "local-containers"), { recursive: true, mode: 0o700 });
	const compose = approvedCompose(source);
	const template: Record<string, string> = compose.services.server.environment;
	const installations = new Map<string, Installation>();
	const nameOf = (folder: string) => `hobo-${sha(folder).slice(0, 20)}`;
	const installed = (project: string) => {
		const found = installations.get(project);
		if (!found) throw new Error(`No installation ${project}`);
		return found;
	};
	const state = {
		at: 1_767_000_000_000,
		platform: "linux/amd64",
		imagesPresent: true,
		archive: true,
		archiveRevision: from,
		backupFails: false,
		free: Number.MAX_SAFE_INTEGER,
		accepts: true,
		upFails: false,
		prepareFails: false,
		busy: 0,
		strayServer: false,
		strayAfterUpgrade: false,
		recoveryUnready: false,
		keyMissing: false,
		unfinishedRestore: false,
		earlierFiles: "a b",
		changed: {} as Record<string, string>,
		log: [] as string[],
		said: [] as string[],
	};
	const approved = new Map<string, string>();
	const upgraded = (project: string) => installed(project).schema === to;
	const answers = (project: string, sql: string) => {
		const answer = (name: string, usual: string) =>
			upgraded(project) ? (state.changed[name] ?? usual) : usual;
		if (sql.includes("information_schema")) return installed(project).schema;
		if (sql.includes("sha256(")) return answer("history", "row");
		if (sql.includes("FROM pg_class")) return "";
		if (sql.includes("extract(epoch")) return "[1]";
		if (sql.includes("to_regclass")) return "present";
		if (sql.includes("vault_entries")) return answer("credentials", "1");
		if (sql.includes("channel_settings")) return answer("channels", "2");
		return "6";
	};
	const host: BackupHost = {
		async docker(command, ...args) {
			const last = args.at(-1) ?? "";
			if (command === "version") return "linux/amd64";
			if (command === "info") return "/invented/docker";
			if (command === "exec") return state.busy-- > 0 ? "1" : "0";
			if (command === "image" && args.includes("{{json .Config.Env}}"))
				return "[]";
			if (command === "image") {
				if (!state.imagesPresent) throw new Error("No such image");
				return `${state.platform} ${digest(last.replace("nod-", "").replace(":", " "))}`;
			}
			if (command === "ps" && last.endsWith("image.revision"))
				return [
					...[...installations].flatMap(([project, { running }]) =>
						running.has("server") ? [project] : [],
					),
					"unrelated",
					...(state.strayServer ? [`hobo-${"0".repeat(20)}`] : []),
				].join("\n");
			if (command === "ps") {
				const project = args.find((arg) => arg.includes("compose.project="));
				const name = project?.split("=").at(-1) ?? "";
				return installations.get(name)?.exists
					? services.map((service) => `${name}/${service}`).join("\n")
					: "";
			}
			if (command === "volume") return "";
			if (command === "stop") {
				state.log.push(`stop ${last.split("/")[1]}`);
				installed(last.split("/")[0] ?? "").running.delete(
					last.split("/")[1] ?? "",
				);
				return "";
			}
			if (args.includes("{{json .Config.Env}}")) {
				const project = last.split("/")[0] ?? "";
				const values = new Map([
					["COMPOSE_PROJECT_NAME", project],
					["NOD_AUTH_TOKEN", installed(project).token],
					["NOD_VAULT_KEY", Buffer.alloc(32, 5).toString("base64")],
					["NOD_POSTGRES_PASSWORD", "3".repeat(64)],
				]);
				return JSON.stringify(
					Object.entries(template).map(
						([name, value]) =>
							`${name}=${value.replace(/\$\{([A-Z0-9_]+)\}/gu, (_all, variable: string) => values.get(variable) ?? "")}`,
					),
				);
			}
			return args
				.slice(args.indexOf("--format") + 2)
				.map((id) => {
					const [project = "", service = ""] = id.split("/");
					const { revision, running } = installed(project);
					const images: Record<string, string> = imagesAt(revision);
					const up = running.has(service);
					return [
						service,
						id,
						images[service] ?? shared,
						up ? "running" : "exited",
						"",
						`${project}_${service}-data`,
					].join("\t");
				})
				.join("\n");
		},
		feed: async (sql, ...args) =>
			answers(args.find((arg) => arg.includes("/"))?.split("/")[0] ?? "", sql),
		measure: async (args) => {
			const project =
				/src=(hobo-[0-9a-f]{20})_/u.exec(args.join(" "))?.[1] ?? "";
			return upgraded(project)
				? (state.changed.files ?? "a b")
				: state.earlierFiles;
		},
		script: () => Promise.reject(new Error("unexpected script")),
		commandLine: async () => "",
	};
	const deployment: Deployment = {
		async down(folder) {
			state.log.push(`down ${basename(folder)}`);
			const found = installations.get(nameOf(folder));
			if (found) Object.assign(found, { exists: false }).running.clear();
		},
		restoreScript: async () => "/invented/restore.sh",
		async prepare(folder, { revision }) {
			await requireUpgradedRevision(home, sha(folder), revision);
			if (state.prepareFails && revision === to)
				throw new Error("Preparation failed.");
			if (state.recoveryUnready && folder.endsWith("-recovered"))
				throw new Error("No owner store is connected.");
			approved.set(folder, revision);
			expect(await pinnedRevisionOf(folder)).toBe(revision);
		},
		async up(folder) {
			const revision = await pinnedRevisionOf(folder);
			const found = installed(nameOf(folder));
			state.log.push(
				`up ${basename(folder)} ${revision === to ? "new" : "old"} on ${found.schema === to ? "new" : "old"}`,
			);
			found.schema = revision;
			if (state.strayAfterUpgrade && revision === to) state.strayServer = true;
			if (state.upFails && revision === to) throw new Error("up failed");
			Object.assign(found, { exists: true, revision });
			for (const name of services) found.running.add(name);
		},
	};
	const openMaintenance = async ({
		projectDir,
	}: {
		readonly projectDir: string;
	}): Promise<LocalContainerMaintenance> => {
		const projectName = nameOf(projectDir);
		if (approved.get(projectDir) !== (await pinnedRevisionOf(projectDir)))
			throw new Error("The approval is for another file.");
		return {
			id: sha(projectDir),
			projectName,
			approved: async () => ({
				composeSha256: "d".repeat(64),
				images: {
					...Object.fromEntries(services.map((name) => [name, shared])),
					...imagesAt(await pinnedRevisionOf(projectDir)),
				},
				services: compose.services,
			}),
			keyReference: (name) => `owner://${name}`,
			key: async () => createSecretKey(randomBytes(32)),
			savedKey: async () =>
				state.keyMissing ? undefined : createSecretKey(randomBytes(32)),
			unfinishedRestore: () => state.unfinishedRestore,
			restore: () => Promise.reject(new Error("unexpected restore")),
			exclusive: (operation) => operation(),
			close: async () => undefined,
		};
	};
	const openBackups: NonNullable<UpgradeOptions["openBackups"]> = async ({
		projectDir,
	}) => {
		const item = { bytes: 1000, sha256: shared };
		const project = nameOf(projectDir);
		const backups: Pick<NodBackups, "close" | "newest" | "run"> = {
			async run() {
				state.log.push(
					`backup ${installed(project).running.has("server") ? "live" : "frozen"}`,
				);
				if (state.backupFails) throw new Error("The backup failed.");
				return { due: undefined, copied: true };
			},
			newest: async () =>
				state.archive
					? {
							digest: shared,
							path: "/invented/backup.nod",
							manifest: parseBackupManifest({
								architecture: "amd64",
								capturedAtMs: state.at,
								composeSha256: shared,
								images: {
									...imagesAt(from),
									inference: shared,
									ingress: shared,
									"model-api": shared,
									postgres: shared,
									runtime: shared,
								},
								items: {
									".env": item,
									"postgres.dump": item,
									"server-data.tar.gz": item,
									"workspace-data.tar.gz": item,
									"workspace-tools.tar.gz": item,
									"browser-data.tar.gz": item,
									"source-commit": item,
									complete: {
										bytes: 24,
										sha256:
											"sha256:b94341b79ee08d3027adf1023f20cfa676d8f7de8b22afa9702dc8d3cc45a5a5",
									},
								},
								project,
								revision: state.archiveRevision,
								runningServices: [...services],
								vaultKeyFingerprint: shared,
							}),
						}
					: undefined,
			close: async () => undefined,
		};
		return backups as NodBackups;
	};
	const restore: NonNullable<UpgradeOptions["restore"]> = async ({
		projectDir,
		release,
	}) => {
		const project = nameOf(projectDir);
		const present = installations.get(project);
		state.log.push(`restore ${basename(projectDir)}`);
		if (present?.exists) return "verified";
		expect(release?.revision).toBe(from);
		add(projectDir, from, false);
		return "loaded";
	};
	function add(folder: string, revision: string, running = true) {
		approved.set(folder, revision);
		installations.set(nameOf(folder), {
			exists: running,
			revision,
			running: new Set(running ? services : []),
			schema: revision,
			token: sha(`token ${folder}`),
		});
	}
	const now = () => state.at++;
	const prepare = (validForMs = day) =>
		withUpgrades(home, now, (journal) =>
			journal.record({
				type: "nod.UpgradePrepared",
				data: {
					revision: to,
					images: imagesAt(to),
					preparedAtMs: state.at,
					validUntilMs: state.at + validForMs,
				},
			}),
		);
	return {
		root,
		home,
		state,
		restore,
		installed: (name: string) => installed(nameOf(join(root, name))),
		prepare,
		async install(name: string, canary: boolean) {
			const folder = join(root, name);
			await copyProject(source, folder, from);
			add(folder, from);
			if (canary)
				await withUpgrades(home, now, (journal) =>
					journal.record({
						type: "nod.UpgradeCanaryCreated",
						data: { project: sha(folder), createdAtMs: state.at },
					}),
				);
		},
		upgrade: (name: string, options: Partial<UpgradeOptions> = {}) =>
			upgradeNod({
				folder: join(root, name),
				home,
				recoveryFolder: join(root, `${name}-recovered`),
				waitMs: 10_000,
				signal: new AbortController().signal,
				deployment,
				now,
				host,
				openMaintenance,
				openBackups,
				restore,
				free: async () => state.free,
				signIn: async (token, projectDir) => {
					const found = installations.get(nameOf(projectDir));
					return state.accepts ||
						(found?.running &&
							found.schema === from &&
							constantTimeEqual(found.token, token))
						? 200
						: 401;
				},
				say: (line) => state.said.push(line),
				...options,
			}),
	};
}

let world: ReturnType<typeof openWorld>;
beforeEach(async () => {
	world = openWorld();
	await world.install("canary", true);
});
afterEach(() => rm(world.root, { recursive: true, force: true }));

const recoveredLog = [
	"stop ingress",
	"stop server",
	"stop browser",
	"stop workspace",
	"backup frozen",
	"down canary",
	"up canary new on old",
	"down canary",
	"restore canary-recovered",
	"up canary-recovered old on old",
	"restore canary-recovered",
];

it("upgrades a canary in place, then the installation once its owner approves", async () => {
	const { home, install, installed, prepare, root, state, upgrade } = world;
	await prepare();
	expect(await upgrade("canary")).toBe("upgraded");
	expect(state.log).toEqual(recoveredLog.slice(0, 7));
	const { attempts, prepared } = await readUpgradeReport(home);
	expect(attempts).toMatchObject([
		{ started: { canary: true, from, to }, verified: { migrated: true } },
	]);

	installed("canary").running.clear();
	await install("own", false);
	state.log.length = 0;
	await expect(upgrade("own")).rejects.toThrow("owner-approval-required");
	expect(state.log).toEqual([]);
	if (!prepared) throw new Error("Nothing was prepared.");
	const approve = approvalOf(sha(join(root, "own")), from, prepared);
	expect(state.said.at(-1)).toContain(approve);
	expect(await upgrade("own", { approve })).toBe("upgraded");

	await prepare();
	await install("other", false);
	await expect(upgrade("other", { approve })).rejects.toThrow(
		"owner-approval-required",
	);
	expect(describeUpgrades(await readUpgradeReport(home))).toContain(
		"6, history unchanged",
	);
});

it.each([
	["preparation-expired", () => world.prepare(1)],
	[
		"candidate-not-prepared",
		() => {
			world.state.imagesPresent = false;
		},
	],
	[
		"incompatible-architecture",
		() => {
			world.state.platform = "linux/arm64";
		},
	],
	[
		"verified-backup-required",
		() => {
			world.state.archive = false;
		},
	],
	[
		"verified-backup-required",
		() => {
			world.state.archiveRevision = to;
		},
	],
	[
		"insufficient-or-unknown-disk",
		() => {
			world.state.free = 10.2 * 1024 ** 3;
		},
	],
	[
		"installation-unhealthy",
		() => {
			world.installed("canary").running.delete("browser");
		},
	],
	[
		"recovery-folder-in-use",
		() => mkdirSync(join(world.root, "canary-recovered")),
	],
	[
		"another-nod-running",
		() => {
			world.state.strayServer = true;
		},
	],
])("refuses with %s before it stops anything", async (reason, spoil) => {
	await world.prepare();
	await spoil();
	await expect(world.upgrade("canary")).rejects.toMatchObject({
		reasons: [reason],
	});
	expect(world.state.log).toEqual([]);
	expect((await readUpgradeReport(world.home)).attempts).toEqual([]);
});

it("refuses an installation while no canary has passed, and never fails one on purpose", async () => {
	const { install, prepare, state, upgrade } = world;
	await prepare();
	await install("own", false);
	await expect(upgrade("own")).rejects.toThrow("passed-canary-required");
	await expect(upgrade("own", { injectFailure: true })).rejects.toThrow(
		"Only a canary",
	);
	expect(state.log).toEqual([]);
});

it("restores the earlier Nod elsewhere after a failure that follows the migration", async () => {
	const { home, installed, prepare, root, state, upgrade } = world;
	await prepare();
	expect(await upgrade("canary", { injectFailure: true })).toBe("recovered");
	expect(state.log).toEqual(recoveredLog);
	expect(state.said).toContain(
		"Failing on purpose. The database was migrated.",
	);
	expect(installed("canary").running.size).toBe(0);
	expect(installed("canary-recovered").running).toContain("server");
	expect((await readUpgradeReport(home)).attempts).toMatchObject([
		{ failed: { reason: "injected" }, recovered: { after: { messages: 6 } } },
	]);
	expect(await pinnedRevisionOf(join(root, "canary"))).toBe(to);
	await expect(
		requireUpgradedRevision(home, sha(join(root, "canary")), from),
	).rejects.toThrow("must not start");
	await forbidOlderRevision(home, "later", from);
	await requireUpgradedRevision(home, "later", to);
	await expect(upgrade("canary")).rejects.toThrow("Upgrade that folder");
});

it.each([
	["history", { history: "other" }],
	["files", { files: "a c" }],
	["credentials", { credentials: "0" }],
	["channels", { channels: "1" }],
])("restores the earlier Nod when its %s changed", async (reason, changed) => {
	const { home, prepare, state, upgrade } = world;
	await prepare();
	state.changed = changed;
	expect(await upgrade("canary")).toBe("recovered");
	expect((await readUpgradeReport(home)).attempts[0]?.failed?.reason).toBe(
		reason,
	);
});

it.each([
	["owner-session", { accepts: false }],
	["start", { upFails: true }],
])("restores the earlier Nod after a failed %s", async (reason, broken) => {
	const { home, prepare, state, upgrade } = world;
	await prepare();
	Object.assign(state, broken);
	expect(await upgrade("canary")).toBe("recovered");
	expect(state.log).toEqual(recoveredLog);
	expect((await readUpgradeReport(home)).attempts[0]?.failed?.reason).toBe(
		reason,
	);
});

it("counts a second running server as a failure and finishes the recovery once it is gone", async () => {
	const { home, prepare, state, upgrade } = world;
	await prepare();
	state.strayAfterUpgrade = true;
	await expect(upgrade("canary")).rejects.toThrow("Another Nod server");
	expect((await readUpgradeReport(home)).attempts[0]).toMatchObject({
		failed: { reason: "scheduler" },
	});
	Object.assign(state, { strayAfterUpgrade: false, strayServer: false });
	expect(await upgrade("canary")).toBe("recovered");
	expect(state.log.filter((line) => line.includes("up canary "))).toEqual([
		"up canary new on old",
	]);
});

it.each([
	["the last backup fails", { backupFails: true }],
	["the new Nod cannot be prepared", { prepareFails: true }],
])("keeps the earlier Nod in place when %s", async (_name, broken) => {
	const { home, installed, prepare, root, state, upgrade } = world;
	await prepare();
	Object.assign(state, broken);
	await expect(upgrade("canary")).rejects.toThrow("before the new Nod started");
	expect(state.log.at(-1)).toBe("up canary old on old");
	expect(state.log.join()).not.toContain("up canary new");
	expect(installed("canary").running.size).toBe(services.length);
	expect(await pinnedRevisionOf(join(root, "canary"))).toBe(from);
	expect((await readUpgradeReport(home)).attempts[0]?.undone).toBeDefined();
	Object.assign(state, { backupFails: false, prepareFails: false });
	expect(await upgrade("canary")).toBe("upgraded");
});

it("copies a folder with one release and working scripts, also from another copy", async () => {
	const folder = join(world.root, "canary");
	mkdirSync(join(world.root, "deeper", "still"), { recursive: true });
	const second = join(world.root, "deeper", "still", "copy");
	await copyProject(folder, second, from);
	const { scripts } = JSON.parse(
		readFileSync(join(second, "package.json"), "utf8"),
	);
	const loader = String(scripts.upgrade).split(" ")[2] ?? "";
	expect(resolve(second, loader)).toBe(
		resolve(source, "../../scripts/lib/ts-loader.mts"),
	);
	const compose = readFileSync(join(folder, "local.compose.json"), "utf8");
	expect(compose).toContain(releaseOf(from).images.server);
	expect(compose).not.toContain(to);
	expect(await pinnedRevisionOf(folder)).toBe(from);
});

it("leaves a busy Nod alone and records nothing", async () => {
	const { home, installed, prepare, state, upgrade } = world;
	await prepare();
	state.busy = 100;
	await expect(upgrade("canary", { waitMs: 1 })).rejects.toThrow(
		"still working",
	);
	expect(state.log).toEqual([]);
	expect(installed("canary").running.size).toBe(services.length);
	expect((await readUpgradeReport(home)).attempts).toEqual([]);
});

it.each(["recoveryUnready", "keyMissing"] as const)(
	"stops nothing while the recovery folder is not ready: %s",
	async (problem) => {
		const { prepare, state, upgrade } = world;
		await prepare();
		state[problem] = true;
		await expect(upgrade("canary")).rejects.toThrow("Nod was not stopped");
		expect(state.log).toEqual([]);
		state[problem] = false;
		expect(await upgrade("canary")).toBe("upgraded");
	},
);

const loadedData = {
	archive: shared,
	capturedAtMs: 1,
	lastChangeAtMs: null,
	loadedAtMs: 1,
	messages: 6,
	sealedValues: 1,
	sourceStoppedAtMs: null,
	startedAtMs: 1,
};

async function recordRestore(home: string, folder: string, event: BackupEvent) {
	const directory = await nodBackupJournal(home, folder);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const journal = openBackupJournal(directory, () => 1);
	await journal.record(event);
	journal.close();
}

it("starts the earlier Nod again after a cut between the new pins and their approval", async () => {
	const { prepare, root, state, upgrade } = world;
	await prepare();
	state.prepareFails = true;
	const cut = upgrade("canary", {
		say(line) {
			if (line.startsWith("Starting the earlier")) throw new Error("cut");
		},
	});
	await expect(cut).rejects.toThrow("Run this command again");
	expect(await pinnedRevisionOf(join(root, "canary"))).toBe(to);
	expect(await upgrade("canary")).toBe("undone");
	expect(state.log.at(-1)).toBe("up canary old on old");
});

it("accepts later changes only after the restored Nod passed one full comparison", async () => {
	const { home, prepare, restore, root, state, upgrade } = world;
	await prepare();
	const damaged = () =>
		upgrade("canary", {
			injectFailure: true,
			async restore(options) {
				state.earlierFiles = "a lost";
				return restore(options);
			},
		});
	await expect(damaged()).rejects.toThrow("before the upgrade: files");
	await expect(damaged()).rejects.toThrow("before the upgrade: files");

	state.earlierFiles = "a b";
	const cut = upgrade("canary", {
		async restore() {
			await recordRestore(home, join(root, "canary-recovered"), {
				type: "nod.BackupRestoreVerified",
				data: { ...loadedData, leftovers: 0, verifiedAtMs: state.at },
			});
			throw new Error("cut");
		},
	});
	await expect(cut).rejects.toThrow("cut");
	state.earlierFiles = "a changed";
	expect(await upgrade("canary")).toBe("recovered");
	expect(describeUpgrades(await readUpgradeReport(home))).toContain(
		"contents changed after the restore",
	);
	await world.install("second", true);
	await expect(
		upgrade("second", { recoveryFolder: join(root, "canary-recovered") }),
	).rejects.toThrow("recovery-folder-in-use");
});

it("repeats a restore that was cut off after it loaded the data", async () => {
	const { home, prepare, root, state, upgrade } = world;
	await prepare();
	const cut = upgrade("canary", {
		injectFailure: true,
		async restore({ archive }) {
			await recordRestore(home, join(root, "canary-recovered"), {
				type: "nod.BackupRestoreLoaded",
				data: loadedData,
			});
			throw new Error(`cut ${archive}`);
		},
	});
	await expect(cut).rejects.toThrow("cut");
	state.unfinishedRestore = true;
	expect(await upgrade("canary")).toBe("recovered");
	expect(state.log).toEqual([
		...recoveredLog.slice(0, 7),
		"down canary",
		...recoveredLog.slice(7),
	]);
});
