import {
	createCipheriv,
	createHash,
	createSecretKey,
	randomBytes,
} from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { LocalContainerMaintenance } from "@hobo/cli/local-container-maintenance";
import { afterEach, beforeEach, expect, it } from "vitest";

import { describeReport } from "../src/backup.mts";
import {
	type BackupItemName,
	type BackupManifest,
	backupItems,
	completeMarker,
	sealBackup,
	vaultKeyFingerprint,
} from "../src/backup-archive.mts";
import type { BackupHost } from "../src/backup-host.mts";
import { services } from "../src/backup-installation.mts";
import { readBackupReport } from "../src/backup-journal.mts";
import { backupLayout } from "../src/backup-vault.mts";
import { nodRelease } from "../src/release.ts";
import { restoreNod } from "../src/restore.mts";
import { approvedCompose } from "./support/approved-compose.ts";

const projectDir = resolve(import.meta.dirname, "..");
const id = "d".repeat(64);
const projectName = `hobo-${"d".repeat(20)}`;
const original = `hobo-${"c".repeat(20)}`;
const image = `sha256:${"b".repeat(64)}`;
const keyRef = "owner://HOBO_CCCCCCCCCCCCCCCC_NOD_BACKUP_KEY";
const vault = Buffer.alloc(32, 5);
const secrets = {
	NOD_AUTH_TOKEN: "1".repeat(64),
	NOD_VAULT_KEY: vault.toString("base64"),
	NOD_POSTGRES_PASSWORD: "3".repeat(64),
};
const renewedToken = "4".repeat(64);
const capturedAtMs = 1_767_000_000_000;
const minute = 60_000;
const dockerRoot = "/invented/docker";

function sealedRow(key = vault) {
	const binding = ["nod-vault-v1", "owner", "https://example.com", "entry"];
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(Buffer.from(JSON.stringify(binding)));
	const body = Buffer.concat([
		cipher.update("invented password"),
		cipher.final(),
	]);
	return JSON.stringify({
		binding,
		sealed: Buffer.concat([nonce, cipher.getAuthTag(), body]).toString(
			"base64",
		),
	});
}

function openWorld() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "nod-restore-")));
	const home = join(root, "home");
	mkdirSync(home, { mode: 0o700 });
	const compose = approvedCompose(projectDir);
	const template: Record<string, string> = compose.services.server.environment;
	const state = {
		at: capturedAtMs + 10 * minute,
		containers: new Set<string>(),
		helpers: [] as string[],
		volumes: false,
		unfinished: false,
		originalRunning: false,
		script: "completes" as "completes" | "fails" | "stops",
		row: sealedRow(),
		token: renewedToken,
		accepted: [renewedToken],
		messages: 6,
		staged: [] as string[],
		settings: "",
		fed: [] as string[],
		removed: 0,
		said: [] as string[],
		close: async (): Promise<void> => undefined,
	};
	const stop = new AbortController();
	const environment = () =>
		Object.entries(template).map(([name, value]) => {
			const values = new Map(
				Object.entries({
					...secrets,
					NOD_AUTH_TOKEN: state.token,
					COMPOSE_PROJECT_NAME: projectName,
				}),
			);
			return `${name}=${value.replace(/\$\{([A-Z0-9_]+)\}/gu, (_all, variable: string) => values.get(variable) ?? "")}`;
		});
	const host: BackupHost = {
		async docker(command, ...args) {
			if (command === "info") return dockerRoot;
			if (command === "ps" && args.includes("volume=volume"))
				return state.helpers.join("\n");
			if (command === "ps")
				return args.some((arg) => arg.endsWith(original))
					? state.originalRunning
						? "server"
						: ""
					: [...state.containers].join("\n");
			if (command === "image") return "[]";
			if (command === "volume") return state.volumes ? "volume" : "";
			if (command === "start") state.containers.add(args[0] ?? "");
			if (command === "rm") state.containers.delete(args[0] ?? "");
			if (command !== "container") return "";
			if (args.includes("{{json .Config.Env}}"))
				return JSON.stringify(environment());
			const at = args.indexOf("--format") + 2;
			return args
				.slice(at)
				.map((name) => [name, name, image, "running", "healthy", ""].join("\t"))
				.join("\n");
		},
		async feed(input) {
			state.fed.push(input);
			if (input.includes("FROM pg_class")) return "vault_entries";
			if (input.includes("FROM vault_entries")) return state.row;
			if (input.includes("extract(epoch")) return `[${capturedAtMs - minute}]`;
			return input.includes("count(*)") ? String(state.messages) : "";
		},
		measure: async () => "",
		async script([, staged = ""]) {
			state.staged = readdirSync(staged).sort();
			state.settings = readFileSync(join(staged, ".env"), "utf8");
			state.volumes = true;
			state.containers.add("postgres");
			if (state.script === "stops") stop.abort();
			if (state.script !== "completes")
				writeFileSync(join(staged, "..", "errors"), "invented failure");
			return {
				pid: undefined,
				finished: Promise.resolve(state.script === "completes" ? 0 : 1),
			};
		},
		commandLine: async () => "",
	};
	const key = createSecretKey(randomBytes(32));
	const store = new Map([[keyRef, key]]);
	const maintenance: LocalContainerMaintenance = {
		id,
		projectName,
		approved: async () => ({
			composeSha256: "d".repeat(64),
			images: Object.fromEntries(services.map((name) => [name, image])),
			services: compose.services,
		}),
		keyReference: (name) => `owner://HOBO_DDDDDDDDDDDDDDDD_${name}`,
		key: async () => undefined,
		savedKey: async (reference) => store.get(reference),
		unfinishedRestore: () => state.unfinished,
		async restore({ load }) {
			if (state.volumes && !state.unfinished) throw new Error("occupied");
			state.unfinished = true;
			try {
				const loaded = await load();
				state.unfinished = false;
				return loaded;
			} catch (error) {
				state.removed += 1;
				state.volumes = false;
				state.containers.clear();
				state.unfinished = false;
				throw error;
			}
		},
		exclusive: (operation) => operation(),
		close: () => state.close(),
	};
	const scriptBytes = "synthetic restore command\n";
	const script = join(root, "restore.sh");
	writeFileSync(script, scriptBytes, { mode: 0o644 });
	const archive = join(root, "backup.nod");
	const items = Object.fromEntries(
		backupItems.map((name) => [name, Buffer.from(`invented ${name}`)]),
	) as Record<BackupItemName, Buffer>;
	items[".env"] = Buffer.from(
		`${Object.entries({ COMPOSE_PROJECT_NAME: original, ...secrets })
			.map(([name, value]) => `${name}=${value}`)
			.join("\n")}\n`,
	);
	items.complete = Buffer.from(completeMarker);
	const seal = async (revision = nodRelease.revision) => {
		items["source-commit"] = Buffer.from(`${revision}\n`);
		const manifest: BackupManifest = {
			capturedAtMs,
			revision,
			architecture: "amd64",
			images: {
				browser: image,
				inference: image,
				ingress: image,
				"model-api": image,
				postgres: image,
				runtime: image,
				server: image,
				workspace: image,
			},
			project: original,
			composeSha256: image,
			vaultKeyFingerprint: vaultKeyFingerprint(secrets.NOD_VAULT_KEY),
			runningServices: [...services],
			items: Object.fromEntries(
				Object.entries(items).map(([name, bytes]) => [
					name,
					{
						bytes: bytes.length,
						sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
					},
				]),
			) as BackupManifest["items"],
		};
		await sealBackup(archive, {
			key,
			keyRef,
			manifest,
			read: async function* (name) {
				yield items[name];
			},
		});
	};
	return {
		root,
		home,
		archive,
		state,
		store,
		seal,
		layout: backupLayout(home, id),
		restore: (options: Partial<Parameters<typeof restoreNod>[0]> = {}) =>
			restoreNod({
				projectDir,
				home,
				archive,
				sourceStoppedAtMs: capturedAtMs + minute,
				script,
				scriptAsset: {
					name: "restore.sh",
					bytes: scriptBytes.length,
					sha256: createHash("sha256").update(scriptBytes).digest("hex"),
					url: "https://example.com/restore.sh",
				},
				signal: stop.signal,
				now: () => state.at,
				host,
				openMaintenance: async () => maintenance,
				free: async () => Number.MAX_SAFE_INTEGER,
				signIn: async (token) => (state.accepted.includes(token) ? 200 : 401),
				say: (line) => state.said.push(line),
				...options,
			}),
	};
}

let world: ReturnType<typeof openWorld>;
beforeEach(async () => {
	world = openWorld();
	await world.seal();
});
afterEach(() => rm(world.root, { recursive: true, force: true }));

function written(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		return entry.isDirectory() ? written(path) : [path];
	});
}

it("loads a backup, then verifies the running copy and reports what it observed", async () => {
	const { layout, restore, state } = world;
	expect(await restore()).toBe("loaded");

	expect(state.staged).toEqual([...backupItems].sort());
	for (const value of Object.values(secrets))
		expect(state.settings).not.toContain(value);
	expect(state.fed.join("\n")).toContain(
		`PASSWORD '${secrets.NOD_POSTGRES_PASSWORD}'`,
	);
	expect(state.containers.size).toBe(0);
	expect(existsSync(layout.work)).toBe(false);
	expect((await readBackupReport(layout.journal)).lastRestore).toBeUndefined();

	await expect(restore()).rejects.toThrow("Run hobo up");
	for (const name of services) state.containers.add(name);
	state.at += 2 * minute;
	state.accepted = [renewedToken, secrets.NOD_AUTH_TOKEN];
	await expect(restore()).rejects.toThrow("original access token");
	state.accepted = [renewedToken];
	state.messages = 5;
	await expect(restore()).rejects.toThrow("fewer messages");
	state.messages = 7;
	state.helpers = ["server", "tar-helper"];
	expect(await restore()).toBe("verified");

	const report = await readBackupReport(layout.journal);
	expect(report.lastRestore).toMatchObject({
		lastChangeAtMs: capturedAtMs - minute,
		leftovers: 1,
		messages: 6,
		sealedValues: 1,
		sourceStoppedAtMs: capturedAtMs + minute,
		startedAtMs: capturedAtMs + 10 * minute,
		verifiedAtMs: capturedAtMs + 12 * minute,
	});
	expect(describeReport(report)).toContain("Whole recovery:      120.0 s");
	const output = [
		...state.said,
		...written(world.home).map((path) => readFileSync(path, "latin1")),
	].join("\n");
	for (const value of [...Object.values(secrets), renewedToken])
		expect(output).not.toContain(value);
});

it("reports an unknown stop time as unknown", async () => {
	const { layout, restore, state } = world;
	await restore({ sourceStoppedAtMs: null });
	for (const name of services) state.containers.add(name);
	await restore({ sourceStoppedAtMs: null });
	const text = describeReport(await readBackupReport(layout.journal));
	expect(text).toMatch(/Original stopped: +unknown/u);
	expect(text).toMatch(/Nod was unavailable: +unknown\n +Checked/u);
});

it.each([
	[
		"a missing key",
		() => world.store.clear(),
		"HOBO_CCCCCCCCCCCCCCCC_NOD_BACKUP_KEY",
	],
	[
		"a wrong key",
		() => world.store.set(keyRef, createSecretKey(randomBytes(32))),
		"",
	],
	[
		"a missing part",
		() => {
			const bytes = readFileSync(world.archive);
			writeFileSync(world.archive, bytes.subarray(0, bytes.length - 40));
		},
		"",
	],
	[
		"an altered part",
		() => {
			const bytes = readFileSync(world.archive);
			bytes[bytes.length >> 1] = (bytes[bytes.length >> 1] ?? 0) ^ 1;
			writeFileSync(world.archive, bytes);
		},
		"",
	],
	[
		"another revision",
		async () => {
			await rm(world.archive);
			await world.seal("e".repeat(40));
		},
		"of that revision",
	],
	[
		"a running original",
		() => {
			world.state.originalRunning = true;
		},
		"still has services",
	],
	[
		"an occupied project",
		() => {
			world.state.volumes = true;
		},
		"occupied",
	],
])("changes nothing for %s", async (_name, spoil, message) => {
	await spoil();
	await expect(world.restore()).rejects.toThrow(message);
	expect(world.state.staged).toEqual([]);
	expect(world.state.removed).toBe(0);
	expect(existsSync(world.layout.work)).toBe(false);
});

it("refuses an impossible stop time and a disk that is too small", async () => {
	const { restore, state } = world;
	await expect(
		restore({ sourceStoppedAtMs: capturedAtMs - 1000 }),
	).rejects.toThrow("earlier than this backup");
	await expect(restore({ sourceStoppedAtMs: state.at + 1 })).rejects.toThrow(
		"in the future",
	);
	for (const full of [world.layout.root, dockerRoot])
		await expect(
			restore({
				free: async (path) => (path === full ? 1024 : Number.MAX_SAFE_INTEGER),
			}),
		).rejects.toThrow(`free disk in ${full}`);
	expect(state.staged).toEqual([]);
	state.unfinished = true;
	const roomAtHome = async (path: string) =>
		path === dockerRoot ? 1024 : Number.MAX_SAFE_INTEGER;
	expect(await restore({ free: roomAtHome })).toBe("loaded");
});

it.each([
	["fails", "did not finish"],
	["stops", "interrupted"],
] as const)(
	"removes what it loaded when Nod's command %s, and can be repeated",
	async (script, message) => {
		const { restore, state } = world;
		state.script = script;
		await expect(restore()).rejects.toThrow(message);
		expect(state).toMatchObject({ removed: 1, volumes: false });
		state.script = "completes";
		expect(await restore({ signal: new AbortController().signal })).toBe(
			"loaded",
		);
	},
);

it("keeps nothing when the saved Vault key does not open the data", async () => {
	const { restore, state } = world;
	state.row = sealedRow(Buffer.alloc(32, 6));
	await expect(restore()).rejects.toThrow("does not open every");
	expect(state).toMatchObject({ removed: 1, volumes: false });
});

it("keeps the result when only the sign-out fails", async () => {
	const { restore, state } = world;
	state.close = () => Promise.reject(new Error("The store did not answer."));
	expect(await restore()).toBe("loaded");
	expect(state.said.at(-1)).toBe(
		"HoBo could not sign out. The store did not answer.",
	);
});
