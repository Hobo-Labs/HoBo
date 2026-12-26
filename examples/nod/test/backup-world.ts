import { createHash, createSecretKey, randomBytes } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { LocalContainerMaintenance } from "@hobo/cli/local-container-maintenance";

import { openNodBackups } from "../src/backup.mts";
import { completeMarker } from "../src/backup-archive.mts";
import type { BackupHost } from "../src/backup-host.mts";
import { services } from "../src/backup-installation.mts";
import { backupKeyName } from "../src/backup-vault.mts";
import { nodRelease } from "../src/release.ts";
import { approvedCompose } from "./support/approved-compose.ts";

export const projectDir = resolve(import.meta.dirname, "..");
const projectName = `hobo-${"c".repeat(20)}`;
export const id = "c".repeat(64);
const image = `sha256:${"b".repeat(64)}`;
export const secrets = {
	NOD_AUTH_TOKEN: "1".repeat(64),
	NOD_VAULT_KEY: "2".repeat(64),
	NOD_POSTGRES_PASSWORD: "3".repeat(64),
};
export const conversation = "invented conversation about marigolds";

export function openWorld() {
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
	const keys = new Map([[backupKeyName, createSecretKey(randomBytes(32))]]);
	const backupKey = keys.get(backupKeyName);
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
		async key(name, { create, replace = false }) {
			const present = keys.get(name);
			if (present ? replace : create)
				keys.set(name, createSecretKey(randomBytes(32)));
			return keys.get(name);
		},
		savedKey: async () => backupKey,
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
	return { root, home, state, open, maintenance, keys };
}

export function written(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		return entry.isDirectory() ? written(path) : [path];
	});
}
