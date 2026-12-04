import { type ChildProcess, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

export function prepareAwsEmulatorImage(
	scratch: string,
	executable: string,
	baseImage: string,
): string {
	const context = join(scratch, "docker-context");
	mkdirSync(context);
	copyFileSync(executable, join(context, "aws-emulator"));
	writeFileSync(
		join(context, "Dockerfile"),
		`FROM ${baseImage}\nCOPY --chmod=0755 aws-emulator /usr/local/bin/aws-emulator\n`,
	);
	return context;
}

export function awsEmulatorRunArgs(
	name: string,
	shared?: { readonly executable: string; readonly image: string },
): string[] {
	if (
		shared &&
		(!shared.executable.startsWith("/") || shared.executable.includes(","))
	)
		throw new Error(
			"Shared emulator path must be absolute and cannot contain a comma",
		);
	const args = [
		"run",
		"-d",
		"--rm",
		"--name",
		name,
		"--read-only",
		"--cap-drop",
		"ALL",
		"--security-opt",
		"no-new-privileges",
		"--tmpfs",
		"/root:rw,noexec,nosuid,size=128m",
		"--tmpfs",
		"/tmp:rw,noexec,nosuid,size=128m",
		"--publish",
		"127.0.0.1::9297",
	];
	if (shared)
		args.push(
			"--mount",
			`type=bind,source=${shared.executable},target=/usr/local/bin/aws-emulator,readonly`,
		);
	args.push(
		shared?.image ?? name,
		"/usr/local/bin/aws-emulator",
		"--bind",
		"0.0.0.0",
		"--port",
		"9297",
		"--auth",
		"off",
		"--telemetry",
		"off",
		"--idle-timeout",
		"900",
	);
	return args;
}

export function awsEmulatorStreamRunArgs(
	name: string,
	image: string,
): string[] {
	return [
		"run",
		"-d",
		"--rm",
		"--name",
		name,
		"--read-only",
		"--cap-drop",
		"ALL",
		"--security-opt",
		"no-new-privileges",
		"--tmpfs",
		"/emulator:rw,exec,nosuid,size=2048m",
		"--tmpfs",
		"/root:rw,noexec,nosuid,size=128m",
		"--tmpfs",
		"/tmp:rw,noexec,nosuid,size=128m",
		"--publish",
		"127.0.0.1::9297",
		image,
		"sleep",
		"1200",
	];
}

export function awsEmulatorStreamStartArgs(name: string): string[] {
	return [
		"exec",
		"-d",
		name,
		"/emulator/opt/aws-emulator/bin/aws-emulator",
		"--bind",
		"0.0.0.0",
		"--port",
		"9297",
		"--auth",
		"off",
		"--telemetry",
		"off",
		"--idle-timeout",
		"900",
	];
}

function completed(child: ChildProcess, operation: string): Promise<void> {
	return new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code) => {
			if (code === 0) resolve();
			else reject(new Error(`${operation} failed`));
		});
	});
}

export async function streamAwsEmulatorPackage(
	archive: string,
	name: string,
	timeoutMs = 180_000,
) {
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 180_000)
		throw new Error("Invalid emulator stream timeout");
	const unpack = spawn("dpkg-deb", ["--fsys-tarfile", archive], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	const extract = spawn(
		"docker",
		["exec", "-i", name, "tar", "-xf", "-", "-C", "/emulator"],
		{
			stdio: ["pipe", "ignore", "inherit"],
		},
	);
	const stop = () => {
		unpack.kill("SIGKILL");
		extract.kill("SIGKILL");
	};
	let timedOut = false;
	const deadline = setTimeout(() => {
		timedOut = true;
		stop();
	}, timeoutMs);
	try {
		const work = [
			pipeline(unpack.stdout, extract.stdin),
			completed(unpack, "unpack AWS emulator"),
			completed(extract, "stream AWS emulator"),
		].map((promise) =>
			promise.catch((error) => {
				stop();
				throw error;
			}),
		);
		const results = await Promise.allSettled(work);
		if (timedOut) throw new Error("AWS emulator stream timed out");
		const failure = results.find((result) => result.status === "rejected");
		if (failure?.status === "rejected") throw failure.reason;
	} finally {
		clearTimeout(deadline);
	}
}
