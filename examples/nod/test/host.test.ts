import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import {
	approvedDestination,
	type Run,
	requireBuildSpace,
	requireImageBuilder,
	requireOutboundAccess,
} from "../src/host.mts";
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
	const script = join(import.meta.dirname, "../host-setup.sh");
	expect(await readFile(script, "utf8")).toMatch(/^#!\/bin\/bash\n/u);
	const result = spawnSync("bash", [script], {
		encoding: "utf8",
		...(process.getuid?.() === 0 && { uid: 65_534, gid: 65_534 }),
	});
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("Run this script as root.");
});
