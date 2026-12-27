import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import {
	approvedDestination,
	hostCommands,
	type Run,
	readableError,
	requireBuildSpace,
	requireImageBuilder,
	requireOutboundAccess,
} from "../src/host.mts";
import { proxySettings } from "../src/proxy.mts";
import { nodRelease } from "../src/release.ts";

const id = `sha256:${"1".repeat(64)}`;
const { images, revision } = nodRelease;

const engine =
	(missing: readonly string[], driver = "overlay2"): Run =>
	async (_command, ...args) => {
		const last = args.at(-1) ?? "";
		if (args[0] === "info")
			return last.includes("DriverStatus") ? driver : "/data/docker";
		if (args[0] === "buildx" || missing.includes(last))
			throw new Error("missing");
		return `linux/amd64 ${id} ${revision}`;
	};

it("asks for the disk that the missing images need", async () => {
	const available = vi.fn(async (_path: string) => 40e9);
	const all = [images.server, images.browser, images.workspace];
	await requireBuildSpace(engine([]), nodRelease, available);
	expect(available).not.toHaveBeenCalled();
	await requireBuildSpace(engine([images.browser]), nodRelease, available);
	await expect(
		requireBuildSpace(engine(all), nodRelease, available),
	).rejects.toThrow(/50 GB of free disk under \/data\/docker, and 40 GB/u);
});

it("checks the disk that holds the containerd image store", async () => {
	const available = async (path: string) =>
		path === "/data/docker" ? 200e9 : 20e9;
	const missing = [images.server, images.browser, images.workspace];
	await requireBuildSpace(engine(missing), nodRelease, available);
	await expect(
		requireBuildSpace(
			engine(missing, "io.containerd.snapshotter.v1"),
			nodRelease,
			available,
		),
	).rejects.toThrow(/under \/var\/lib\/containerd, and 20 GB/u);
});

it("explains a Docker engine that does not run on this host", async () => {
	await expect(
		requireBuildSpace(engine([images.server]), nodRelease, async () => {
			throw new Error("ENOENT");
		}),
	).rejects.toThrow(/Docker Engine installed directly on Linux/u);
	await expect(requireImageBuilder(engine([]))).rejects.toThrow(
		/Docker Buildx plugin/u,
	);
});

it("names every address the host cannot reach", async () => {
	const request: typeof fetch = async (input) => {
		if (String(input) !== nodRelease.repository) throw new Error("blocked");
		return new Response(null, { status: 404 });
	};
	await requireOutboundAccess([nodRelease.repository], request);
	await expect(
		requireOutboundAccess(
			[nodRelease.repository, nodRelease.model.url],
			request,
		),
	).rejects.toThrow(`cannot reach ${nodRelease.model.url}.`);
});

it("keeps approved volumes until the owner names a new list", async () => {
	const { volumes } = JSON.parse(
		await readFile(new URL("../local.compose.json", import.meta.url), "utf8"),
	);
	const adopted = (requested?: string[], previous?: string[]) =>
		approvedDestination(Object.keys(volumes), requested, previous)
			.adoptedVolumes;
	expect(adopted()).toEqual([]);
	expect(adopted(["postgres-data", "postgres-data"])).toEqual([
		"postgres-data",
	]);
	expect(adopted(undefined, ["postgres-data", "retired"])).toEqual([
		"postgres-data",
	]);
	expect(adopted(["server-data"], ["postgres-data"])).toEqual(["server-data"]);
	expect(adopted([""], ["postgres-data"])).toEqual([]);
	expect(() => adopted(["database"])).toThrow("Nod has no volume database");
});

it("runs the host setup only as root on a supported system", async () => {
	const script = await readFile(
		join(import.meta.dirname, "../host-setup.sh"),
		"utf8",
	);
	expect(script).toMatch(/^#!\/bin\/bash\n/u);
	const result = spawnSync("bash", ["-s"], {
		cwd: "/",
		encoding: "utf8",
		input: script,
		...(process.getuid?.() === 0 && { uid: 65_534, gid: 65_534 }),
	});
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("Run this script as root.");
});

it("shows why a tool failed without its credentials or terminal codes", async () => {
	const run = hostCommands(tmpdir());
	await expect(
		run("tar", "--list", "--file=missing-password=hunter2hunter2"),
	).rejects.toThrow(
		/^tar --list failed\.[^\n]+\ntar: (?!.*hunter2).*\[redacted\]/su,
	);
	const build = [
		...Array.from({ length: 40 }, (_, step) => `step ${step}`),
		"\u001b[31mERROR\u001b[0m: proxy http://owner:hunter2@proxy.test:8080 refused",
		"password=abc\u200bhunter2",
		"exit code: 1",
	].join("\n");
	const shown = readableError(build);
	expect(shown).toMatch(/^step 2\d\n/u);
	expect(shown).toContain("ERROR: proxy [redacted] refused");
	expect(shown).toMatch(/exit code: 1$/u);
	expect(shown).not.toContain("hunter2");
	expect(shown).not.toContain("\u001b");
});

it("passes the shell’s proxy to image builds by name only", () => {
	const address = "http://owner:hunter2@proxy.test:8080";
	const remote = proxySettings({
		HTTPS_PROXY: "http://ignored.test",
		https_proxy: address,
		NO_PROXY: "internal.test",
	});
	expect(remote.variables).toEqual({
		HTTPS_PROXY: address,
		https_proxy: address,
		NO_PROXY: "internal.test",
		no_proxy: "internal.test",
	});
	expect(remote.buildOptions).toContain("HTTPS_PROXY");
	expect(remote.buildOptions.join()).not.toMatch(/hunter2|--network/u);
	for (const host of ["127.0.0.1", "localhost", "[::1]"])
		expect(
			proxySettings({ HTTP_PROXY: `http://${host}:3128` }).buildOptions,
		).toContain("--network=host");
	expect(proxySettings({ NO_PROXY: "internal.test" })).toMatchObject({
		proxied: false,
		buildOptions: [],
	});
	expect(() => proxySettings({ HTTPS_PROXY: "proxy.test:8080" })).toThrow(
		/Set HTTPS_PROXY to an http/u,
	);
});
