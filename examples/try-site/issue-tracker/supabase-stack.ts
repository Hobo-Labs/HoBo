import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isJsonObject, isJsonString, type JsonValue } from "@hobo/core/json";
import type { SupabaseConnection } from "./supabase-tracker.js";

const run = promisify(execFile);
export const SUPABASE_CLI = "supabase@3.7.0";
const unusedServices = [
	"imgproxy",
	"mailpit",
	"postgres-meta",
	"studio",
	"edge-runtime",
	"logflare",
	"vector",
	"supavisor",
];

export type StackPlace = {
	readonly project: string;
	readonly port: number;
};

export function stackConfig({ project, port }: StackPlace) {
	return {
		project_id: project,
		api: { port, schemas: ["public"], max_rows: 200 },
		db: { port: port + 1, shadow_port: port + 2, major_version: 17 },
		realtime: { enabled: true },
		storage: { enabled: true, file_size_limit: "1MiB" },
		studio: { enabled: false },
		local_smtp: { enabled: false },
		edge_runtime: { enabled: false },
		analytics: { enabled: false },
		auth: {
			enable_signup: true,
			enable_anonymous_sign_ins: false,
			minimum_password_length: 12,
			email: { enable_signup: true, enable_confirmations: false },
		},
	};
}

async function docker(...args: readonly string[]) {
	const { stdout } = await run("docker", args);
	return stdout.split("\n").filter(Boolean);
}

function connection(status: JsonValue): SupabaseConnection {
	if (
		!isJsonObject(status) ||
		!isJsonString(status.API_URL) ||
		!isJsonString(status.PUBLISHABLE_KEY)
	)
		throw new Error("The Supabase CLI did not report its address and key.");
	return { url: status.API_URL, publishableKey: status.PUBLISHABLE_KEY };
}

export function supabaseStack(place: StackPlace) {
	const { project } = place;
	const network = `${project}-network`;
	const owned = `label=com.supabase.cli.project=${project}`;

	const supabase = async (...args: readonly string[]) => {
		const directory = await mkdtemp(path.join(tmpdir(), "hobo-issues-"));
		try {
			const migrations = path.join(directory, "supabase", "migrations");
			await mkdir(migrations, { recursive: true });
			await cp(
				path.join(import.meta.dirname, "schema.sql"),
				path.join(migrations, "20261226000000_issues.sql"),
			);
			await writeFile(
				path.join(directory, "supabase", "config.jsonc"),
				JSON.stringify(stackConfig(place)),
			);
			const { stdout } = await run(
				"pnpm",
				["--silent", "dlx", SUPABASE_CLI, ...args, `--workdir=${directory}`],
				{
					cwd: directory,
					env: {
						...process.env,
						SUPABASE_TELEMETRY_DISABLED: "1",
						SUPABASE_NO_UPDATE_NOTIFIER: "1",
					},
				},
			);
			return stdout;
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	};
	const networks = () =>
		docker("network", "ls", "--quiet", "--filter", `name=^${network}$`);

	return {
		async start() {
			if ((await networks()).length === 0)
				await docker(
					"network",
					"create",
					"--opt",
					"com.docker.network.bridge.host_binding_ipv4=127.0.0.1",
					network,
				);
			await supabase(
				"start",
				"--yes",
				`--network-id=${network}`,
				`--exclude=${unusedServices.join(",")}`,
			);
			return connection(JSON.parse(await supabase("status", "-o", "json")));
		},
		async stop() {
			await supabase("stop");
		},
		async remove() {
			await supabase("stop", "--no-backup");
			if ((await networks()).length > 0) await docker("network", "rm", network);
		},
		async software() {
			const images = await docker(
				"ps",
				"--filter",
				owned,
				"--format",
				"{{.Image}}",
			);
			return images.map((image) => image.split("/").at(-1) ?? image).sort();
		},
		async publishedPorts() {
			return (
				await docker("ps", "--filter", owned, "--format", "{{.Ports}}")
			).flatMap((ports) =>
				ports.split(", ").filter((port) => port.includes("->")),
			);
		},
		async leftovers() {
			const [containers, volumes, ownNetworks] = await Promise.all([
				docker("ps", "--all", "--quiet", "--filter", owned),
				docker("volume", "ls", "--quiet", "--filter", owned),
				networks(),
			]);
			return [...containers, ...volumes, ...ownNetworks];
		},
	};
}
