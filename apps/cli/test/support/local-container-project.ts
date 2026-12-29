import { createHash } from "node:crypto";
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
import { join } from "node:path";
import { parseArgv } from "@hobo/commands";
import { createBrokerAwareUpCommand } from "../../src/broker-up-command.js";
import type { LocalContainerHost } from "../../src/local-container-engine.js";
import type { startLocalDeployment } from "../../src/local-deployment.js";
import { createDefaultYardRuntime } from "../../src/platform/compose.js";

const gatewayMode = "com.docker.network.bridge.gateway_mode";
export const isolatedNetwork = {
	internal: true,
	driver_opts: {
		[`${gatewayMode}_ipv4`]: "isolated",
		[`${gatewayMode}_ipv6`]: "isolated",
	},
};

function sha256(value: string) {
	return createHash("sha256").update(value).digest("hex");
}

export async function localContainerProject(options: {
	readonly image: string;
	readonly port: number;
	readonly start?: typeof startLocalDeployment;
	readonly host?: LocalContainerHost;
	readonly accessSecret?: string | undefined;
	readonly trialSeconds?: number;
	readonly close?: () => Promise<void>;
}) {
	const { image, port } = options;
	const root = await realpath(await mkdtemp(join(tmpdir(), "hobo-sealed-")));
	const projectDir = join(root, "project");
	const hoboHome = join(root, "home");
	const approvals = join(hoboHome, "local-containers");
	await mkdir(join(projectDir, "src"), { recursive: true });
	await mkdir(approvals, { recursive: true, mode: 0o700 });
	await writeFile(
		join(projectDir, "package.json"),
		JSON.stringify({ type: "module" }),
	);
	await writeFile(
		join(projectDir, "src/bindle.mjs"),
		`import { bindle } from ${JSON.stringify(import.meta.resolve("@hobo/bindles"))};
export default bindle("sealed-notes", (b) => ({
	web: b.container({ image: ${JSON.stringify(image)}, endpoints: { http: { port: ${port}, external: true } } }),
}));
`,
	);
	const compose = JSON.stringify({
		services: {
			web: {
				image,
				pull_policy: "never",
				init: true,
				command: ["/node", "/server.mjs"],
				ports: [`127.0.0.1:${port}:${port}`],
				networks: ["entry"],
				environment: {
					PORT: String(port),
					ACCESS: "${ACCESS}",
					VAULT: "${VAULT}",
				},
				volumes: [{ type: "volume", source: "notes", target: "/data" }],
				healthcheck: {
					test: ["CMD", "/node", "/server.mjs", "--check"],
					interval: "1s",
					timeout: "3s",
					retries: 20,
				},
			},
		},
		networks: { entry: {} },
		volumes: { notes: {} },
	});
	await writeFile(join(projectDir, "local.compose.json"), compose);
	const id = sha256(projectDir);
	await writeFile(
		join(approvals, `${id}.json`),
		JSON.stringify({
			schemaVersion: "hobo.local-containers/v1",
			projectDir,
			composeSha256: sha256(compose),
			images: { web: image },
			assets: {},
			files: {},
			secrets: { ACCESS: "hex", VAULT: "base64" },
			accessSecret: "accessSecret" in options ? options.accessSecret : "ACCESS",
			trialSeconds: options.trialSeconds,
		}),
		{ mode: 0o600 },
	);
	const values = new Map<string, string>();
	const issued = new Set<string>();
	const output: string[] = [];
	const trialRuntime =
		options.trialSeconds === undefined
			? undefined
			: createDefaultYardRuntime({ dataDir: join(hoboHome, "runtime") });
	const command = createBrokerAwareUpCommand({
		env: {},
		...(trialRuntime && { trialRuntime }),
		persistentLocal: true,
		openOwnerSession: () => ({
			establish: async () => ({ status: "established", store: "Infisical" }),
			entries: () => ({
				read: async (name) => values.get(name),
				write: async (name, value) => {
					issued.add(value);
					values.set(name, value);
				},
			}),
			close: options.close ?? (async () => undefined),
		}),
		localContainerHost: options.host,
		...(options.start && { startLocalDeployment: options.start }),
	});
	const prefix = `HOBO_${id.slice(0, 16).toUpperCase()}_`;
	return {
		projectDir,
		hoboHome,
		projectName: `hobo-${id.slice(0, 20)}`,
		values,
		issued,
		output,
		accessEntry: `${prefix}ACCESS`,
		vaultEntry: `${prefix}VAULT`,
		async up(...args: string[]) {
			const parsed = parseArgv(["up", "--home", hoboHome, ...args], {
				cwd: projectDir,
			});
			const result = await command.run({
				context: {
					cwd: projectDir,
					projectDir,
					identity: null,
					clients: { readApi: "local", runtime: "local" },
				},
				flags: { ...parsed.flags },
				args: parsed.args,
				verb: "up",
				emitProgress: (message) => output.push(message),
			});
			output.push(JSON.stringify(result));
			return result;
		},
		async exposures() {
			const files = await readdir(root, {
				recursive: true,
				withFileTypes: true,
			});
			const contents = await Promise.all(
				files
					.filter((file) => file.isFile())
					.map((file) => readFile(join(file.parentPath, file.name), "latin1")),
			);
			const places = [...output, ...contents];
			return [...issued].filter((value) =>
				places.some((place) => place.includes(value)),
			);
		},
		remove: () => rm(root, { recursive: true, force: true }),
	};
}
