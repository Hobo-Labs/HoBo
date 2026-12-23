import { spawnSync } from "node:child_process";
import { join } from "node:path";

export type Run = (
	command: "git" | "docker" | "tar",
	...args: string[]
) => string;

export function hostCommands(scratch: string): Run {
	return (command, ...args) => {
		const result = spawnSync(command, args, {
			cwd: scratch,
			env: {
				PATH: "/usr/local/bin:/usr/bin:/bin",
				HOME: scratch,
				DOCKER_HOST: "unix:///var/run/docker.sock",
				DOCKER_CONFIG: join(scratch, "docker"),
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_TERMINAL_PROMPT: "0",
			},
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: args[0] === "build" ? 3_600_000 : 900_000,
		});
		if (result.status !== 0)
			throw new Error(
				`${command} ${args[0]} failed. Check disk space, connectivity and tool permissions.`,
			);
		return result.stdout.trim();
	};
}

export function requireSupportedHost(run: Run) {
	const host = run(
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
		run("docker", "compose", "version", "--short"),
	)?.[1];
	if (Number(api ?? 0) < 48 || Number(compose ?? 0) < 2)
		throw new Error(
			"Nod needs Linux amd64, Docker Engine 28 or newer and Compose v2 or newer.",
		);
}

export function requireDigestPreservingStore(run: Run) {
	const status = run("docker", "info", "--format", "{{json .DriverStatus}}");
	if (!status.includes("io.containerd.snapshotter.v1"))
		throw new Error(
			"Retained bundles need Docker’s containerd image store, which keeps image digests unchanged. Turn it on in the Docker daemon settings and retry.",
		);
}

export function inspectImage(run: Run, image: string, revision?: string) {
	const format =
		"{{.Os}}/{{.Architecture}} {{.Id}}" +
		(revision
			? ' {{index .Config.Labels "org.opencontainers.image.revision"}}'
			: "");
	const [platform, id, label] = run(
		"docker",
		"image",
		"inspect",
		"--format",
		format,
		image,
	).split(" ");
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
