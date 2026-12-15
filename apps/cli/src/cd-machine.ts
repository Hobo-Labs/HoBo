import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { get } from "node:http";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { z } from "zod";
import type { ApplicationBundle } from "./cd-application.js";
import { parseJsonValue } from "./json.js";
import { acquireLocalStateLock } from "./local-state-lock.js";

const service = z.strictObject({
	name: z.string().regex(/^[a-zA-Z0-9][\w.-]{0,99}$/u),
	port: z.number().int().min(1).max(65535),
});
export const machineTarget = z.strictObject({
	type: z.literal("machine"),
	root: z.string().refine(isAbsolute),
	service: service.optional(),
});
type Service = z.infer<typeof service>;
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const pointer = z.strictObject({ freight: digest, entry: z.string().min(1) });
const state = z.strictObject({
	owner: z.string(),
	fence: z.string().regex(/^\d+$/u),
	active: pointer.optional(),
	recovery: pointer.nullable().optional(),
});
type State = z.infer<typeof state>;
const run = promisify(execFile);
export const systemServices = {
	async change(name: string, action: "stop" | "restart") {
		const options = { timeout: 30000, windowsHide: true, maxBuffer: 65536 };
		if (process.platform === "linux") {
			await run("/usr/bin/systemctl", ["--user", action, "--", name], options);
		} else if (process.platform === "darwin") {
			const target = `gui/${process.getuid?.()}/${name}`;
			await run(
				"/bin/launchctl",
				action === "restart"
					? ["kickstart", "-k", target]
					: ["kill", "SIGTERM", target],
				options,
			);
		} else if (process.platform === "win32") {
			const script = action === "restart" ? "Restart-Service" : "Stop-Service";
			await run(
				"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
				[
					"-NoLogo",
					"-NonInteractive",
					"-NoProfile",
					"-Command",
					script,
					"-Name",
					name,
					"-ErrorAction",
					"Stop",
				],
				options,
			);
		} else throw new Error("Unsupported service platform.");
	},
	async healthy(port: number, freight: string, signal: AbortSignal) {
		return new Promise<boolean>((resolve) => {
			const request = get(
				{
					hostname: "127.0.0.1",
					port,
					path: "/healthz",
					agent: false,
					signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
				},
				(response) => {
					resolve(
						response.statusCode === 200 &&
							response.headers["x-hobo-freight"] === freight,
					);
					response.destroy();
				},
			);
			request.on("error", () => resolve(false));
		});
	},
};

async function readState(path: string, owner: string): Promise<State> {
	try {
		const saved = state.parse(parseJsonValue(await readFile(path, "utf8")));
		if (saved.owner !== owner)
			throw new Error("The installation is owned by another Camp.");
		return saved;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return { owner, fence: "0" };
		throw error;
	}
}

async function update(path: string, value: State) {
	const temp = `${path}.${randomUUID()}`;
	try {
		await writeFile(temp, JSON.stringify(value), {
			flag: "wx",
			mode: 0o600,
			flush: true,
		});
		await rename(temp, path);
	} finally {
		await rm(temp, { force: true });
	}
}

async function intact(directory: string, app: ApplicationBundle) {
	try {
		if ((await realpath(directory)) !== directory) return false;
		const entries = await readdir(directory, {
			recursive: true,
			withFileTypes: true,
		});
		if (
			entries.some((e) => !e.isDirectory() && !e.isFile()) ||
			entries.filter((e) => e.isFile()).length !== app.files.size
		)
			return false;
		for (const [name, bytes] of app.files) {
			const path = join(directory, name);
			const stat = await lstat(path);
			if (
				!stat.isFile() ||
				stat.nlink !== 1 ||
				stat.size !== bytes.length ||
				(await realpath(path)) !== path ||
				sha256Digest(await readFile(path)) !== sha256Digest(bytes)
			)
				return false;
		}
		return true;
	} catch {
		return false;
	}
}

async function stage(root: string, directory: string, app: ApplicationBundle) {
	if (await intact(directory, app)) return;
	const temp = await mkdtemp(join(root, ".install-"));
	try {
		for (const [name, bytes] of app.files) {
			const path = join(temp, name);
			await mkdir(dirname(path), { recursive: true, mode: 0o700 });
			await writeFile(path, bytes, {
				flag: "wx",
				mode:
					app.spec.kind === "native" && name === app.spec.entry ? 0o500 : 0o400,
				flush: true,
			});
		}
		if (!(await intact(temp, app)))
			throw new Error("Staged application verification failed.");
		await rename(temp, directory);
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}

export type MachineRelease = Readonly<{
	app: ApplicationBundle;
	owner: string;
	freight: string;
	fence: bigint;
	write: boolean;
	signal: AbortSignal;
}>;
export async function installMachine(
	target: z.infer<typeof machineTarget>,
	release: MachineRelease,
	services = systemServices,
) {
	const { app, freight, fence, owner, write, signal } = release;
	const { platform, arch, kind } = app.spec;
	const { service, root } = target;
	if (
		!digest.safeParse(freight).success ||
		fence < 1n ||
		(platform !== "portable" && platform !== process.platform) ||
		(arch !== "universal" && arch !== process.arch) ||
		!(service
			? kind === "native" || kind === "service"
			: kind === "static" || kind === "native")
	)
		throw new Error("Incompatible machine target.");
	if ((await realpath(root)) !== root || !(await lstat(root)).isDirectory())
		throw new Error("Use a private existing machine directory.");
	const directory = join(root, freight.slice(7));
	const entry = join(directory, app.spec.entry);
	const path = join(root, "active.json");
	const unlock = write
		? acquireLocalStateLock(join(root, "lease.sqlite"))
		: undefined;
	try {
		signal.throwIfAborted();
		let previous = await readState(path, owner);
		if (BigInt(previous.fence) > fence)
			throw new Error("Stale installation fence.");
		if (previous.recovery !== undefined) {
			if (!write) return false;
			const restore = previous.recovery;
			previous = {
				owner,
				fence: String(fence),
				active: restore ?? undefined,
			};
			await update(path, previous);
			if (service)
				await services.change(service.name, restore ? "restart" : "stop");
		}
		const active =
			previous.active?.freight === freight && previous.active.entry === entry;
		const verified = active && (await intact(directory, app));
		const ready =
			verified &&
			(!service || (await services.healthy(service.port, freight, signal)));
		if (!write) return ready;
		const retained = { ...previous, fence: String(fence) };
		if (previous.fence !== retained.fence) await update(path, retained);
		if (ready) return true;
		await stage(root, directory, app);
		signal.throwIfAborted();
		await update(path, {
			owner,
			fence: String(fence),
			active: { freight, entry },
			recovery: service ? (previous.active ?? null) : undefined,
		});
		try {
			if (service) await startService(service, freight, signal, services);
			signal.throwIfAborted();
			if (service)
				await update(path, {
					owner,
					fence: String(fence),
					active: { freight, entry },
				});
			return true;
		} catch (error) {
			await update(path, retained);
			if (service)
				await services.change(
					service.name,
					previous.active ? "restart" : "stop",
				);
			throw error;
		}
	} finally {
		unlock?.();
	}
}

async function startService(
	service: Service,
	freight: string,
	signal: AbortSignal,
	services: typeof systemServices,
) {
	await services.change(service.name, "restart");
	for (let attempt = 0; attempt < 12; attempt++) {
		signal.throwIfAborted();
		if (await services.healthy(service.port, freight, signal)) return;
		await wait(500, undefined, { signal });
	}
	throw new Error("Service did not report the new release.");
}
