import { execFile } from "node:child_process";
import { get } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";

export type MachineServices = Readonly<{
	change(name: string, action: "stop" | "restart"): Promise<void>;
	healthy(port: number, build: string, signal: AbortSignal): Promise<boolean>;
	available?(name: string): Promise<boolean>;
}>;

export const BUILD_HEADER = "x-hobo-build";

const run = promisify(execFile);

export const LAUNCHD_QUIET_POLLS = 25;
export const LAUNCHD_EXIT_POLLS = 60;

export async function stopLaunchdJob(
	target: string,
	launchctl: (args: string[]) => Promise<{ stdout: string }>,
	pause: () => Promise<void> = () => wait(500),
) {
	let signalled: string | undefined;
	let signalFailure: unknown;
	let quiet = 0;
	const limit = LAUNCHD_EXIT_POLLS + 2 * LAUNCHD_QUIET_POLLS;
	for (let attempt = 0; attempt < limit; attempt++) {
		if (attempt) await pause();
		const { stdout } = await launchctl(["print", target]);
		const pid = /^\s*pid = (\d+)$/mu.exec(stdout)?.[1];
		quiet = pid ? 0 : quiet + 1;
		if (quiet === LAUNCHD_QUIET_POLLS) return;
		if (!pid || pid === signalled) continue;
		try {
			await launchctl(["kill", "SIGTERM", target]);
			signalled = pid;
		} catch (error) {
			signalFailure = error;
		}
	}
	throw new Error("The launchd service did not stop.", {
		cause: signalFailure,
	});
}

export const systemServices = {
	async available(name: string) {
		const options = { timeout: 10000, windowsHide: true, maxBuffer: 65536 };
		if (process.platform === "linux") {
			const result = await run(
				"/usr/bin/systemctl",
				["--user", "show", "--property=LoadState,CanStart,CanStop", "--", name],
				options,
			);
			const flags = result.stdout.split("\n");
			return (
				flags.includes("LoadState=loaded") &&
				flags.includes("CanStart=yes") &&
				flags.includes("CanStop=yes")
			);
		}
		if (process.platform === "darwin") {
			await run(
				"/bin/launchctl",
				["print", `gui/${process.getuid?.()}/${name}`],
				options,
			);
			return true;
		}
		if (process.platform === "win32") {
			await run(
				"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
				[
					"-NoLogo",
					"-NonInteractive",
					"-NoProfile",
					"-Command",
					"Get-Service",
					`-Name:${name}`,
					"-ErrorAction",
					"Stop",
				],
				options,
			);
			return true;
		}
		return false;
	},
	async change(name: string, action: "stop" | "restart") {
		const options = { timeout: 30000, windowsHide: true, maxBuffer: 65536 };
		if (process.platform === "linux") {
			await run("/usr/bin/systemctl", ["--user", "--", action, name], options);
		} else if (process.platform === "darwin") {
			const target = `gui/${process.getuid?.()}/${name}`;
			const launchctl = (args: string[]) =>
				run("/bin/launchctl", args, options);
			if (action === "restart") await launchctl(["kickstart", "-k", target]);
			else await stopLaunchdJob(target, launchctl);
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
					`-Name:${name}`,
					"-ErrorAction",
					"Stop",
				],
				options,
			);
		} else throw new Error("Unsupported service platform.");
	},
	async healthy(port: number, build: string, signal: AbortSignal) {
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
							response.headers[BUILD_HEADER] === build,
					);
					response.destroy();
				},
			);
			request.on("error", () => resolve(false));
		});
	},
};

export async function startService(
	service: Readonly<{ name: string; port: number }>,
	build: string,
	signal: AbortSignal,
	services: MachineServices,
	beforeProbe?: () => Promise<void>,
) {
	await services.change(service.name, "restart");
	await beforeProbe?.();
	for (let attempt = 0; attempt < 12; attempt++) {
		signal.throwIfAborted();
		if (await services.healthy(service.port, build, signal)) return;
		await wait(500, undefined, { signal });
	}
	throw new Error("Service did not report the new release.");
}
