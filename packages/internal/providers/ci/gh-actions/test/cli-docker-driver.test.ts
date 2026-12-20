import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	builderPruneArgs,
	createCliDockerDriver,
	dockerSocketMountCreateArgs,
} from "../src/isolated-worker/cli-docker-driver.js";

describe("cli docker driver socket mount", () => {
	it("adds the socket bind mount and matching --group-add for the socket gid", () => {
		const args = dockerSocketMountCreateArgs(true, () => 998);
		expect(args).toEqual([
			"-v",
			"/var/run/docker.sock:/var/run/docker.sock",
			"--group-add",
			"998",
		]);
	});

	it("omits socket flags unless the fleet allows host Docker", () => {
		expect(dockerSocketMountCreateArgs(false, () => 998)).toEqual([]);
	});
});

describe("cli docker driver builder prune", () => {
	it("enforces the storage cap without an age exemption", () => {
		expect(builderPruneArgs("4GB")).toEqual([
			"builder",
			"prune",
			"--force",
			"--keep-storage",
			"4GB",
		]);
	});

	it("rejects invalid cap arguments", () => {
		expect(() => builderPruneArgs("4GB --filter until=24h")).toThrow(
			"invalid builder keep-storage",
		);
	});
});

describe("cli docker container inventory", () => {
	it("lists and strictly parses worker containers by label", async () => {
		const dir = mkdtempSync(join(tmpdir(), "fake-docker-ps-"));
		try {
			const bin = join(dir, "docker");
			const log = join(dir, "args");
			writeFileSync(
				bin,
				`#!/bin/sh\nprintf '%s' "$*" > "${log}"\nprintf '%s\\n' '{"ID":"${"a".repeat(64)}","Names":"hobo-running","State":"running"}' '{"ID":"${"b".repeat(64)}","Names":"hobo-exited","State":"exited"}'\n`,
			);
			chmodSync(bin, 0o755);
			const driver = createCliDockerDriver({ binary: bin, env: {} });

			await expect(driver.list?.("hobo.ci/isolated=1")).resolves.toEqual([
				{
					name: "hobo-running",
					containerId: "a".repeat(64),
					state: "running",
				},
				{
					name: "hobo-exited",
					containerId: "b".repeat(64),
					state: "exited",
				},
			]);
			expect(readFileSync(log, "utf8")).toBe(
				"ps -a --no-trunc --filter label=hobo.ci/isolated=1 --format json",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects malformed container inventory instead of guessing", async () => {
		const dir = mkdtempSync(join(tmpdir(), "fake-docker-ps-invalid-"));
		try {
			const bin = join(dir, "docker");
			writeFileSync(
				bin,
				`#!/bin/sh\nprintf '%s\\n' '{"ID":"short","Names":"hobo-running","State":"running"}'\n`,
			);
			chmodSync(bin, 0o755);
			const driver = createCliDockerDriver({ binary: bin, env: {} });
			await expect(driver.list?.("hobo.ci/isolated=1")).rejects.toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("counts running containers that mount the pnpm store", async () => {
		const dir = mkdtempSync(join(tmpdir(), "fake-docker-volume-"));
		try {
			const bin = join(dir, "docker");
			const log = join(dir, "args");
			writeFileSync(
				bin,
				`#!/bin/sh\nprintf '%s' "$*" > "${log}"\nprintf '%s\\n' abc def\n`,
			);
			chmodSync(bin, 0o755);
			const driver = createCliDockerDriver({ binary: bin, env: {} });

			await expect(
				driver.containersUsingVolume("/srv/pnpm-store"),
			).resolves.toBe(2);
			expect(readFileSync(log, "utf8")).toBe(
				"ps -q --filter volume=/srv/pnpm-store",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("cli docker memory peaks", () => {
	async function measure(script: string): Promise<number | undefined> {
		const dir = mkdtempSync(join(tmpdir(), "fake-docker-memory-peak-"));
		try {
			const bin = join(dir, "docker");
			writeFileSync(bin, script);
			chmodSync(bin, 0o755);
			const driver = createCliDockerDriver({ binary: bin, env: {} });
			return await driver.memoryPeak?.("hobo-job", "container-1");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	it("parses cgroup v2 bytes and rounds up to MiB", async () => {
		await expect(
			measure(
				"#!/bin/sh\nif [ \"$5\" = /sys/fs/cgroup/memory.peak ]; then printf '2147483649\\n'; exit 0; fi\nexit 1\n",
			),
		).resolves.toBe(2_049);
	});

	it("falls back to the cgroup v1 peak", async () => {
		await expect(
			measure(
				'#!/bin/sh\nif [ "$5" = /sys/fs/cgroup/memory.peak ]; then exit 1; fi\nif [ "$5" = /sys/fs/cgroup/memory/memory.max_usage_in_bytes ]; then printf \'1073741824\\n\'; exit 0; fi\nexit 1\n',
			),
		).resolves.toBe(1_024);
	});

	it("returns undefined for non-numeric output", async () => {
		await expect(
			measure("#!/bin/sh\nprintf 'not-a-number\\n'\n"),
		).resolves.toBeUndefined();
	});
});

describe("cli docker image pull (runner-host controller images)", () => {
	const IMAGE = `ghcr.io/hobo-labs/hobo/hobo-ci-worker@sha256:${"d".repeat(64)}`;

	it("pulls an image reference with docker pull and nothing else", async () => {
		const dir = mkdtempSync(join(tmpdir(), "fake-docker-pull-"));
		try {
			const bin = join(dir, "docker");
			const log = join(dir, "args");
			writeFileSync(bin, `#!/bin/sh\nprintf '%s' "$*" > "${log}"\n`);
			chmodSync(bin, 0o755);
			const driver = createCliDockerDriver({ binary: bin, env: {} });
			await driver.pull(IMAGE);
			expect(readFileSync(log, "utf8")).toBe(`pull -- ${IMAGE}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses an option-shaped or whitespace image reference before docker runs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "fake-docker-pull-bad-"));
		try {
			const bin = join(dir, "docker");
			const log = join(dir, "args");
			writeFileSync(bin, `#!/bin/sh\nprintf '%s' "$*" > "${log}"\n`);
			chmodSync(bin, 0o755);
			const driver = createCliDockerDriver({ binary: bin, env: {} });
			await expect(driver.pull("--all-tags")).rejects.toThrow(
				"invalid image reference",
			);
			await expect(driver.pull("a b")).rejects.toThrow(
				"invalid image reference",
			);
			expect(() => readFileSync(log, "utf8")).toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

type DockerCommand = Readonly<{
	path: readonly string[];
	values: readonly string[];
	booleans: readonly string[];
	interspersed: boolean;
}>;

type ParsedDockerArgv = Readonly<{
	options: Readonly<Record<string, readonly string[]>>;
	operands: readonly string[];
}>;

function parseDockerArgv(
	argv: readonly string[],
	command: DockerCommand,
): ParsedDockerArgv {
	expect(argv.slice(0, command.path.length)).toEqual(command.path);
	const rest = argv.slice(command.path.length);
	const options: Record<string, string[]> = {};
	const operands: string[] = [];
	for (let index = 0; index < rest.length; index++) {
		const arg = rest[index] ?? "";
		if (arg === "--")
			return { options, operands: [...operands, ...rest.slice(index + 1)] };
		if (arg.length < 2 || !arg.startsWith("-")) {
			operands.push(arg);
			if (!command.interspersed)
				return { options, operands: [...operands, ...rest.slice(index + 1)] };
			continue;
		}
		const long = arg.startsWith("--");
		const separator = arg.indexOf("=");
		const name = long
			? arg.slice(2, separator === -1 ? undefined : separator)
			: arg.slice(1, 2);
		const inline = long
			? separator === -1
				? undefined
				: arg.slice(separator + 1)
			: arg.length > 2
				? arg.slice(2)
				: undefined;
		if (command.values.includes(name)) {
			const value = inline ?? rest[++index];
			if (value === undefined)
				throw new Error(`flag needs an argument: ${arg}`);
			options[name] = [...(options[name] ?? []), value];
		} else if (command.booleans.includes(name) && inline === undefined) {
			options[name] = [...(options[name] ?? []), "true"];
		} else throw new Error(`unknown flag: ${arg}`);
	}
	return { options, operands };
}

const RUN_FLAGS = {
	values: [
		"name",
		"network",
		"label",
		"user",
		"memory",
		"memory-swap",
		"cpu-shares",
		"blkio-weight",
		"env",
		"v",
		"group-add",
		"cap-drop",
		"security-opt",
		"pids-limit",
		"tmpfs",
		"mount",
		"cpus",
	],
	booleans: ["rm", "init", "read-only"],
	interspersed: false,
} as const;

const dockerData = fc
	.oneof(
		fc.string({ minLength: 1 }),
		fc.string().map((value) => `-${value}`),
		fc.string().map((value) => `--${value}`),
	)
	.filter((value) => !value.includes("\0"));

describe("cli docker driver argv", () => {
	it("delivers container ids, names, images, users and env values to docker as themselves", async () => {
		let recorded: readonly string[] | undefined;
		const driver = createCliDockerDriver({
			binary: "docker",
			env: {},
			run: async (args) => {
				recorded = [...args];
				return { stdout: "" };
			},
		});
		const call = async <Result>(
			operation: () => Promise<Result> | undefined,
			command: DockerCommand,
		): Promise<ParsedDockerArgv> => {
			recorded = undefined;
			await Promise.resolve(operation()).catch(() => undefined);
			if (recorded === undefined) throw new Error("docker was not called");
			return parseDockerArgv(recorded, command);
		};
		const plain = (
			path: readonly string[],
			values: readonly string[] = [],
			booleans: readonly string[] = [],
		): DockerCommand => ({
			path,
			values,
			booleans,
			interspersed: true,
		});
		const execCommand: DockerCommand = {
			path: ["exec"],
			values: [],
			booleans: ["i", "d"],
			interspersed: false,
		};
		await fc.assert(
			fc.asyncProperty(
				dockerData,
				dockerData,
				dockerData,
				dockerData,
				async (id, name, image, value) => {
					const path = "/run/hobo/secret";
					expect(
						(await call(() => driver.start("n", id), plain(["start"])))
							.operands,
					).toEqual([id]);
					expect(
						(await call(() => driver.stop("n", id), plain(["stop"], ["t"])))
							.operands,
					).toEqual([id]);
					expect(
						(await call(() => driver.remove("n", id), plain(["rm"], [], ["f"])))
							.operands,
					).toEqual([id]);
					expect(
						(
							await call(
								() => driver.isRunning("n", id),
								plain(["inspect"], ["f"]),
							)
						).operands,
					).toEqual([id]);
					expect(
						(
							await call(
								() => driver.exitState?.("n", id),
								plain(["inspect"], ["format"]),
							)
						).operands,
					).toEqual([id]);
					expect(
						(await call(() => driver.rename?.(id, name), plain(["rename"])))
							.operands,
					).toEqual([id, name]);
					expect(
						(
							await call(
								() => driver.updateResources?.(id, { cpuShares: 512 }),
								plain(["update"], ["cpu-shares", "blkio-weight"]),
							)
						).operands,
					).toEqual([id]);
					expect(
						(
							await call(
								() => driver.containerExists?.(name),
								plain(["container", "inspect"]),
							)
						).operands,
					).toEqual([name]);
					expect(
						(
							await call(
								() => driver.inspectImage?.(image),
								plain(["image", "inspect"]),
							)
						).operands,
					).toEqual([image]);
					expect(
						(await call(() => driver.exec("n", id, ["true"]), execCommand))
							.operands,
					).toEqual([id, "true"]);
					expect(
						(
							await call(
								() => driver.execDetached?.("n", id, ["true"]),
								execCommand,
							)
						).operands,
					).toEqual([id, "true"]);
					expect(
						(await call(() => driver.exists?.("n", id, path), execCommand))
							.operands,
					).toEqual([id, "test", "-e", path]);
					expect(
						(
							await call(
								() => driver.readContainerFile?.("n", id, path),
								execCommand,
							)
						).operands,
					).toEqual([id, "cat", path]);
					expect(
						(await call(() => driver.memoryPeak?.("n", id), execCommand))
							.operands[0],
					).toBe(id);
					expect(
						(
							await call(
								() => driver.writeSecret?.("n", id, path, value),
								execCommand,
							)
						).operands[0],
					).toBe(id);
					const probe = await call(
						() => driver.probeImage?.(image, ["true"], value),
						{ path: ["run"], ...RUN_FLAGS },
					);
					expect(probe.options.user).toEqual([value]);
					expect(probe.operands).toEqual([image, "true"]);
					const created = await call(
						() =>
							driver.create({
								name,
								image,
								runAsUser: value,
								timeoutMs: 1,
								env: { KEY: value },
								command: ["true"],
							}),
						{ path: ["create"], ...RUN_FLAGS },
					);
					expect(created.options.name).toEqual([name]);
					expect(created.options.user).toEqual([value]);
					expect(created.options.env).toEqual([`KEY=${value}`]);
					expect(created.operands).toEqual([image, "true"]);
				},
			),
			{ numRuns: 25 },
		);
	});

	it("hands option-shaped values to a real docker process unchanged", async () => {
		const dir = mkdtempSync(join(tmpdir(), "fake-docker-argv-"));
		try {
			const bin = join(dir, "docker");
			const log = join(dir, "argv");
			const stdin = join(dir, "stdin");
			writeFileSync(
				bin,
				`#!/bin/sh\nprintf '%s\\0' "$@" > "${log}"\n[ "$2" = -i ] && cat > "${stdin}"\nexit 0\n`,
			);
			chmodSync(bin, 0o755);
			const driver = createCliDockerDriver({ binary: bin, env: {} });
			await driver.writeSecret?.("n", "--id", "/run/hobo/secret", "-value");
			expect(readFileSync(log, "utf8").split("\0").slice(0, -1)).toEqual([
				"exec",
				"-i",
				"--",
				"--id",
				"sh",
				"-c",
				"umask 077 && cat > /run/hobo/secret",
			]);
			expect(readFileSync(stdin, "utf8")).toBe("-value");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("cli docker driver abort", () => {
	it("kills the whole docker process group when its signal aborts", async () => {
		const dir = mkdtempSync(join(tmpdir(), "fake-docker-abort-"));
		try {
			const bin = join(dir, "docker");
			const pidFile = join(dir, "pid");
			writeFileSync(
				bin,
				`#!/bin/sh\nsleep 60 &\nprintf %s "$!" > "${pidFile}.tmp"\nmv "${pidFile}.tmp" "${pidFile}"\nwait\n`,
			);
			chmodSync(bin, 0o755);
			const controller = new AbortController();
			const driver = createCliDockerDriver({
				binary: bin,
				env: { PATH: process.env.PATH ?? "" },
				signal: controller.signal,
			});
			const writing = driver.writeSecret?.("n", "id", "/run/hobo/secret", "v");
			const grandchild = await waitForPid(pidFile);
			controller.abort();
			await expect(writing).rejects.toThrow("secret write failed");
			await expect(waitForExit(grandchild)).resolves.toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses to start docker once its signal has aborted", async () => {
		const dir = mkdtempSync(join(tmpdir(), "fake-docker-aborted-"));
		try {
			const controller = new AbortController();
			controller.abort();
			const driver = createCliDockerDriver({
				binary: join(dir, "docker"),
				env: {},
				signal: controller.signal,
			});
			await expect(driver.start("n", "id")).rejects.toThrow(
				"docker call aborted",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

async function waitForPid(file: string): Promise<number> {
	for (let attempt = 0; attempt < 400; attempt++) {
		try {
			const pid = Number(readFileSync(file, "utf8"));
			if (Number.isSafeInteger(pid) && pid > 1) return pid;
		} catch {}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("fake docker never started its child");
}

function processExited(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return true;
	}
	try {
		return / Z /u.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
	} catch {
		return true;
	}
}

async function waitForExit(pid: number): Promise<boolean> {
	for (let attempt = 0; attempt < 400; attempt++) {
		if (processExited(pid)) return true;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	process.kill(pid, "SIGKILL");
	return false;
}
