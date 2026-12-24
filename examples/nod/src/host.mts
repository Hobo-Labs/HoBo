import { spawn } from "node:child_process";
import { once } from "node:events";
import { statfs } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { stripVTControlCharacters } from "node:util";
import { CREDENTIAL_PATTERNS, redactMatches } from "@hobo/redaction";

import { whenInterrupted } from "./cleanup.mts";
import type { ProxyVariables } from "./proxy.mts";
import type { Release } from "./release.ts";

export type Run = (
	command: "git" | "docker" | "tar",
	...args: string[]
) => Promise<string>;

const errorBytes = 65_536;
const errorLines = 20;
const errorCharacters = 3_000;

async function lastText(stream: Readable) {
	let last = "";
	stream.setEncoding("utf8");
	for await (const chunk of stream) last = `${last}${chunk}`.slice(-errorBytes);
	return last;
}

export function readableError(output: string) {
	const plain = stripVTControlCharacters(output)
		.replaceAll("\r", "\n")
		.replace(/[^\P{Cc}\n\t]|\p{Cf}/gu, "");
	return redactMatches(plain, CREDENTIAL_PATTERNS)
		.split("\n")
		.filter((line) => line.trim())
		.slice(-errorLines)
		.join("\n")
		.slice(-errorCharacters);
}

export function hostCommands(scratch: string, proxy: ProxyVariables = {}): Run {
	return async (command, ...args) => {
		const child = spawn(command, args, {
			cwd: scratch,
			env: {
				PATH: "/usr/local/bin:/usr/bin:/bin",
				HOME: scratch,
				DOCKER_HOST: "unix:///var/run/docker.sock",
				DOCKER_CONFIG: join(scratch, "docker"),
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_TERMINAL_PROMPT: "0",
				...proxy,
			},
			stdio: ["ignore", "pipe", "pipe"],
			timeout: args[0] === "build" ? 3_600_000 : 900_000,
		});
		const forgetChild = whenInterrupted(() => child.kill());
		let detail = "";
		try {
			const [output, errors, [status]] = await Promise.all([
				text(child.stdout),
				lastText(child.stderr),
				once(child, "close"),
			]);
			if (status === 0) return output.trim();
			detail = readableError(errors);
		} catch {
		} finally {
			forgetChild();
		}
		throw new Error(
			`${command} ${args[0]} failed. Check disk space, connectivity and tool permissions.${detail && `\n${detail}`}`,
		);
	};
}

export async function requireSupportedHost(run: Run) {
	const host = await run(
		"docker",
		"version",
		"--format",
		"{{.Server.Os}}/{{.Server.Arch}} {{.Server.APIVersion}}",
	);
	if (host.startsWith("linux/arm64 "))
		throw new Error(
			"Nod for Linux arm64 is unavailable until an arm64 build is independently verified. Use a Linux amd64 host.",
		);
	const api = /^linux\/amd64 1\.(\d+)$/u.exec(host)?.[1];
	const compose = /^v?(\d+)\./u.exec(
		await run("docker", "compose", "version", "--short"),
	)?.[1];
	if (Number(api ?? 0) < 48 || Number(compose ?? 0) < 2)
		throw new Error(
			"Nod needs Linux amd64, Docker Engine 28 or newer and Compose v2 or newer.",
		);
}

export async function requireImageBuilder(run: Run) {
	try {
		await run("docker", "buildx", "version");
	} catch {
		throw new Error(
			"Building Nod needs the Docker Buildx plugin. Install docker-buildx-plugin, or docker-buildx for Ubuntu’s own Docker package.",
		);
	}
}

const imageBuildBytes = 50_000_000_000;
const firstInstallMib = 10_240;
const containerdRoot = "/var/lib/containerd";

export async function availableBytes(path: string) {
	const { bavail, bsize } = await statfs(path);
	return bavail * bsize;
}

export async function requireBuildSpace(
	run: Run,
	{ images, revision }: Release,
	available = availableBytes,
) {
	const applications = [images.server, images.browser, images.workspace];
	const built = await Promise.allSettled(
		applications.map((image) => inspectImage(run, image, revision)),
	);
	const missing = built.filter(({ status }) => status === "rejected").length;
	if (missing === 0) return;
	const needed = (imageBuildBytes * missing) / applications.length;
	const root = await run("docker", "info", "--format", "{{.DockerRootDir}}");
	const checked = [
		{
			path: root,
			free: await available(root).catch(() => {
				throw new Error(
					`Docker keeps its data in ${root}, which this account cannot find on this host. Use Docker Engine installed directly on Linux.`,
				);
			}),
		},
	];
	if (await usesContainerdStore(run)) {
		const free = await available(containerdRoot).catch(() => undefined);
		if (free !== undefined) checked.push({ path: containerdRoot, free });
	}
	const short = checked.find(({ free }) => free < needed);
	if (short)
		throw new Error(
			`Building the missing Nod images needs ${Math.ceil(needed / 1e9)} GB of free disk under ${short.path}, and ${Math.floor(short.free / 1e9)} GB is available. Free space or use a larger disk.`,
		);
}

export async function requireOutboundAccess(
	urls: readonly string[],
	request: typeof fetch = fetch,
) {
	const reached = await Promise.all(
		urls.map((url) =>
			request(url, {
				method: "HEAD",
				signal: AbortSignal.timeout(15_000),
			}).then(
				() => true,
				() => false,
			),
		),
	);
	const blocked = urls.filter((_, index) => !reached[index]);
	if (blocked.length)
		throw new Error(
			`This host cannot reach ${blocked.join(", ")}. Allow outbound HTTPS to these addresses and the hosts they redirect to, or set HTTPS_PROXY to your proxy, then retry.`,
		);
}

export function approvedDestination(
	volumes: readonly string[],
	requested: readonly string[] | undefined,
	previous: readonly string[] | undefined,
) {
	const unknown = requested?.find((name) => name && !volumes.includes(name));
	if (unknown !== undefined)
		throw new Error(
			`Nod has no volume ${unknown}. Use --adopt with one of ${volumes.join(", ")}.`,
		);
	const adopted = requested ?? previous ?? [];
	return {
		minFreeDiskMib: firstInstallMib,
		adoptedVolumes: volumes.filter((name) => adopted.includes(name)),
	};
}

async function usesContainerdStore(run: Run) {
	const status = await run(
		"docker",
		"info",
		"--format",
		"{{json .DriverStatus}}",
	);
	return status.includes("io.containerd.snapshotter.v1");
}

export async function requireDigestPreservingStore(run: Run) {
	if (!(await usesContainerdStore(run)))
		throw new Error(
			"Retained bundles need Docker’s containerd image store, which keeps image digests unchanged. Turn it on in the Docker daemon settings and retry.",
		);
}

export async function inspectImage(run: Run, image: string, revision?: string) {
	const format =
		"{{.Os}}/{{.Architecture}} {{.Id}}" +
		(revision
			? ' {{index .Config.Labels "org.opencontainers.image.revision"}}'
			: "");
	const description = await run(
		"docker",
		"image",
		"inspect",
		"--format",
		format,
		image,
	);
	const [platform, id, label] = description.split(" ");
	if (
		platform !== "linux/amd64" ||
		!id ||
		!/^sha256:[a-f0-9]{64}$/u.test(id) ||
		(revision && label !== revision)
	)
		throw new Error(
			`Invalid platform, revision or image identity for ${image}.`,
		);
	return id;
}
