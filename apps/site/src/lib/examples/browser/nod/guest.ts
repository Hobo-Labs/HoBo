import { modelId } from "@hobo/ai/model-route";
import { modelHost } from "@hobo/ai/models";
import { isJsonString, parseJsonObject } from "@hobo/core/json";
import type { FsSource, Mount } from "unkernel/web";

export const nodRoot = "/data/hobo-nod";
export const nodDisk = "hobo-nod";
export const ingressPort = 4312;
export const serverPort = 4310;
const assetsMount = "/mnt/hobo-nod";

export type Pinned = { url: string; sha256: string };
export type NodAssets = {
	node: Pinned;
	postgres: Pinned;
	app: Pinned & { revision: string };
};

export const runtimeAssets = {
	node: {
		url: "https://registry.npmjs.org/node-linux-arm64/-/node-linux-arm64-24.24.0.tgz",
		sha256: "0d3ea9c292fb3bb66eac4ab36ae3faf70f195c352874fff273b9cbaa8f91cdf8",
	},
	postgres: {
		url: "https://registry.npmjs.org/@embedded-postgres/linux-arm64/-/linux-arm64-17.12.0-beta.19.tgz",
		sha256: "033849333040e6552d54250f7849e215aeb4b59440da4c9379a86cd9f3e8815d",
	},
} as const satisfies Omit<NodAssets, "app">;

type Result = { exitCode: number | null; stdout: string; stderr: string };
type Running = {
	readonly stdout: ReadableStream<Uint8Array>;
	readonly stderr: ReadableStream<Uint8Array>;
	readonly ended: Promise<unknown>;
};

export interface NodMachine {
	exec(
		file: string,
		args?: readonly string[],
		opts?: { user?: string; env?: Record<string, string>; timeout?: number },
	): Promise<Result>;
	spawn(
		file: string,
		args: readonly string[],
		opts: { pty: false; user?: string; env?: Record<string, string> },
	): Promise<Running>;
	fetch(input: string, init?: RequestInit): Promise<Response>;
	mount(path: string, fs: FsSource): Promise<Mount>;
}

export type Download = (
	name: keyof NodAssets,
	asset: Pinned,
) => Promise<Uint8Array>;

const pg = `${nodRoot}/postgres/native`;

function stage(name: keyof NodAssets) {
	const source = `${assetsMount}/${name}.tgz`;
	if (name === "node")
		return `rm -rf ${nodRoot}/node && mkdir -p ${nodRoot}/node && tar -xzf ${source} -C ${nodRoot}/node --strip-components=2 package/bin/node`;
	if (name === "postgres")
		return `rm -rf ${nodRoot}/postgres && mkdir -p ${nodRoot}/postgres && tar -xzf ${source} -C ${nodRoot}/postgres --strip-components=1 && cd ${nodRoot}/postgres && ${nodRoot}/node/node -e 'const fs=require("fs"),path=require("path");for(const l of require("./native/pg-symlinks.json")){fs.rmSync(l.target,{force:true});fs.symlinkSync(path.basename(l.source),l.target)}'`;
	return `rm -rf ${nodRoot}/app && mkdir -p ${nodRoot}/app && tar -xzf ${source} -C ${nodRoot}/app`;
}

export function installScript(missing: readonly (keyof NodAssets)[]) {
	return [
		"set -e",
		`mkdir -p ${nodRoot}/data/workspaces`,
		...missing.map(stage),
		`chown -R user:user ${nodRoot}`,
	].join("\n");
}

export const prepareScript = [
	"set -e",
	"umask 077",
	`if [ ! -f ${nodRoot}/owner.json ]; then ${nodRoot}/node/node -e 'const c=require("crypto");process.stdout.write(JSON.stringify({token:c.randomBytes(32).toString("base64url"),vault:c.randomBytes(32).toString("base64")}))' > ${nodRoot}/owner.next && mv ${nodRoot}/owner.next ${nodRoot}/owner.json; fi`,
	`if [ ! -f ${nodRoot}/pgdata/PG_VERSION ]; then rm -rf ${nodRoot}/pgdata; LD_LIBRARY_PATH=${pg}/lib ${pg}/bin/initdb -D ${nodRoot}/pgdata -U nod --auth=trust -E UTF8 --locale=C >/dev/null; fi`,
].join("\n");

export function serverEnvironment(owner: { token: string; vault: string }) {
	return {
		NODE_ENV: "production",
		NOD_ENVIRONMENT: "production",
		NOD_HOST: "127.0.0.1",
		PORT: String(serverPort),
		NOD_PUBLIC_URL: `http://127.0.0.1:${serverPort}`,
		NOD_DATA_ROOT: `${nodRoot}/data`,
		NOD_WEB_ROOT: `${nodRoot}/app/dist/web`,
		NOD_AUTH_TOKEN: owner.token,
		NOD_VAULT_KEY: owner.vault,
		NOD_PRIVACY_NOTICE_FILE: `${nodRoot}/app/owner.md`,
		DATABASE_URL: `postgresql://nod@127.0.0.1:5432/postgres`,
		LLM_PROVIDER: "compatible",
		LLM_MODEL: modelId,
		OPENAI_COMPATIBLE_BASE_URL: `http://${modelHost}/v1`,
		NOD_ANALYTICS_ENABLED: "false",
		NOD_FEEDBACK_ENABLED: "false",
		NOD_ONBOARDING_EMAIL_URL: "",
		NOD_TRACES_URL: "",
		OTEL_EXPORTER_OTLP_ENDPOINT: "",
	};
}

function parseOwner(text: string) {
	const value = parseJsonObject(text);
	const { token, vault } = value;
	if (
		!isJsonString(token) ||
		!isJsonString(vault) ||
		!/^[A-Za-z0-9_-]{43,}$/.test(token)
	)
		throw new Error("The saved owner entry is damaged.");
	return { token, vault };
}

export async function sh(vm: NodMachine, script: string, user = "root") {
	const result = await vm.exec("sh", ["-c", script], { user, timeout: 900000 });
	if (result.exitCode !== 0)
		throw new Error(
			result.stderr.trim().split("\n").at(-1) || "A setup step failed.",
		);
	return result.stdout;
}

async function sessionStatus(vm: Pick<NodMachine, "fetch">) {
	try {
		const response = await vm.fetch(
			`http://127.0.0.1:${ingressPort}/api/session`,
			{
				headers: { accept: "application/json" },
			},
		);
		await response.body?.cancel();
		return response.status;
	} catch {
		return 0;
	}
}

export async function finishSetup(vm: Pick<NodMachine, "fetch">) {
	const response = await vm.fetch(
		`http://127.0.0.1:${ingressPort}/api/account`,
		{
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"x-hobo-same-origin": "1",
			},
			body: JSON.stringify({ onboardingCompleted: true, usageData: false }),
		},
	);
	await response.body?.cancel();
	if (!response.ok) throw new Error("Nod could not finish its setup.");
}

export async function signedIn(vm: Pick<NodMachine, "fetch">, key: string) {
	const status = await sessionStatus(vm);
	if (status === 200) return true;
	if (status !== 401) return false;
	const response = await vm.fetch(
		`http://127.0.0.1:${ingressPort}/api/access`,
		{
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hobo-same-origin": "1",
			},
			body: JSON.stringify({ key }),
		},
	);
	await response.body?.cancel();
	if (response.status !== 204 || (await sessionStatus(vm)) !== 200)
		throw new Error("Nod did not open its private session.");
	return true;
}

export async function deployNod(
	vm: NodMachine,
	assets: NodAssets,
	download: Download,
	report: (step: string) => void,
	log: (bytes: Uint8Array) => void = () => undefined,
	wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
) {
	report("Checking this browser’s Linux disk…");
	const saved = await sh(
		vm,
		`cat ${nodRoot}/installed.json 2>/dev/null || echo '{}'`,
	);
	const installed = new Map(Object.entries(parseJsonObject(saved)));
	const names = ["node", "postgres", "app"] as const;
	const missing = names.filter(
		(name) => installed.get(name) !== assets[name].sha256,
	);
	if (missing.length) {
		const files: Record<string, Uint8Array> = {};
		for (const name of missing) {
			report(
				`Downloading ${name === "app" ? "Nod" : name === "node" ? "Node.js" : "PostgreSQL"}…`,
			);
			files[`${name}.tgz`] = await download(name, assets[name]);
		}
		const mount = await vm.mount(assetsMount, files);
		report("Installing Nod and its database on the Linux disk…");
		try {
			await sh(vm, installScript(missing));
		} finally {
			await mount.unmount();
		}
		const stamp = JSON.stringify(
			Object.fromEntries(names.map((name) => [name, assets[name].sha256])),
		);
		await sh(vm, `printf '%s' '${stamp}' > ${nodRoot}/installed.json && sync`);
	} else await sh(vm, installScript([]));
	await sh(vm, prepareScript, "user");
	const owner = parseOwner(await sh(vm, `cat ${nodRoot}/owner.json`, "user"));
	const setUp =
		(
			await sh(vm, `[ -f ${nodRoot}/setup-done ] && echo yes || echo no`)
		).trim() === "yes";
	report("Starting PostgreSQL…");
	await sh(
		vm,
		`rm -f ${nodRoot}/pgdata/postmaster.pid; LD_LIBRARY_PATH=${pg}/lib ${pg}/bin/pg_ctl -D ${nodRoot}/pgdata -o "-k /tmp -c listen_addresses=127.0.0.1" -l ${nodRoot}/postgres.log -w -t 300 start >/dev/null`,
		"user",
	);
	report("Starting Nod…");
	const node = `${nodRoot}/node/node`;
	const ingress = await vm.spawn(
		node,
		[
			"--",
			`${nodRoot}/app/ingress.mjs`,
			`${nodRoot}/cookies.txt`,
			`${nodRoot}/cookies.next`,
			String(ingressPort),
			String(serverPort),
		],
		{
			pty: false,
			user: "user",
		},
	);
	const server = await vm.spawn(
		node,
		[`${nodRoot}/app/src/server/server.mjs`],
		{
			pty: false,
			user: "user",
			env: serverEnvironment(owner),
		},
	);
	let stopped = false;
	for (const process of [ingress, server]) {
		for (const stream of [process.stdout, process.stderr])
			void stream
				.pipeTo(new WritableStream({ write: (bytes) => log(bytes) }))
				.catch(() => undefined);
		void process.ended.then(() => {
			stopped = true;
		});
	}
	for (let attempt = 0; attempt < 400 && !stopped; attempt++) {
		if (await signedIn(vm, owner.token)) {
			if (!setUp) {
				await finishSetup(vm);
				await sh(vm, `touch ${nodRoot}/setup-done && sync`);
			}
			return;
		}
		await wait(1500);
	}
	throw new Error(
		stopped ? "Nod stopped while starting." : "Nod took too long to start.",
	);
}

export async function stopNod(vm: Pick<NodMachine, "exec">) {
	const result = await vm.exec(
		"sh",
		[
			"-c",
			`LD_LIBRARY_PATH=${pg}/lib ${pg}/bin/pg_ctl -D ${nodRoot}/pgdata -m fast stop && sync`,
		],
		{ user: "user", timeout: 60000 },
	);
	if (result.exitCode !== 0)
		throw new Error("Nod could not stop its database cleanly.");
}
