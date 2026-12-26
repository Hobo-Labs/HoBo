import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { runCodegen } from "@hobo/codegen";
import { parseSourceDateEpoch } from "@hobo/runtime-componentize";
import { describe, expect, it } from "vitest";
import {
	buildContainerImage,
	validateContainerArchive,
} from "../src/container-build.js";
import { sha256Bytes } from "../src/events.js";
import { runBuild, writeBuildFixtureProject } from "../src/run-build.js";

type LayerCase =
	| "single"
	| "raw"
	| "corrupt"
	| "shared"
	| "size"
	| "diff"
	| "encoding";

async function archiveFixture(root: string, mode: LayerCase): Promise<Buffer> {
	const layout = join(root, "layout");
	const blobs = join(layout, "blobs/sha256");
	await mkdir(blobs, { recursive: true });
	const filesystem = join(root, "filesystem");
	await mkdir(join(filesystem, "app"), { recursive: true });
	await writeFile(
		join(filesystem, "app/main.mjs"),
		'process.stdout.write("actual image application");',
	);
	const layerTar = execFileSync("tar", ["-cf", "-", "-C", filesystem, "."]);
	async function blob(content: Buffer, mediaType: string) {
		const digest = sha256Bytes(content);
		await writeFile(join(blobs, digest.slice(7)), content);
		return { mediaType, digest, size: content.length };
	}
	const layer = await blob(
		mode === "raw" ? layerTar : gzipSync(layerTar),
		mode === "raw"
			? "application/vnd.oci.image.layer.v1.tar"
			: "application/vnd.oci.image.layer.v1.tar+gzip",
	);
	const layers = [layer];
	const diffIds = [sha256Bytes(layerTar)];
	if (mode !== "single" && mode !== "corrupt") {
		layers.push({
			...layer,
			size: mode === "size" ? layer.size + 1 : layer.size,
			mediaType: mode === "encoding" ? "unsupported" : layer.mediaType,
		});
		diffIds.push(mode === "diff" ? layer.digest : sha256Bytes(layerTar));
	}
	const config = await blob(
		Buffer.from(
			JSON.stringify({
				architecture: "arm64",
				os: "linux",
				rootfs: { type: "layers", diff_ids: diffIds },
				config: { Entrypoint: ["node", "/app/main.mjs"] },
			}),
		),
		"application/vnd.oci.image.config.v1+json",
	);
	const manifest = await blob(
		Buffer.from(
			JSON.stringify({
				schemaVersion: 2,
				mediaType: "application/vnd.oci.image.manifest.v1+json",
				config,
				layers,
			}),
		),
		"application/vnd.oci.image.manifest.v1+json",
	);
	await writeFile(
		join(layout, "oci-layout"),
		JSON.stringify({ imageLayoutVersion: "1.0.0" }),
	);
	await writeFile(
		join(layout, "index.json"),
		JSON.stringify({ schemaVersion: 2, manifests: [manifest] }),
	);
	if (mode === "corrupt")
		await writeFile(
			join(blobs, layer.digest.slice(7)),
			Buffer.alloc(layer.size),
		);
	return execFileSync("tar", [
		"-cf",
		"-",
		"-C",
		layout,
		"oci-layout",
		"index.json",
		"blobs",
	]);
}

describe("executable container artifact boundary", () => {
	it("drains a failed container batch in service order before starting more work", async () => {
		const root = await mkdtemp(join(tmpdir(), "hobo-build-pair-"));
		const services = ["e", "d", "c", "b", "a"].map((name) => ({
			name,
			language: "python",
			runtime: "container" as const,
			sourceRoot: name,
			entrypoint: `${name}/app.py`,
		}));
		const steps: string[] = [];
		try {
			await writeBuildFixtureProject(root, { services });
			await runCodegen({ projectRoot: root, check: false });
			await expect(
				runBuild({
					json: true,
					projectRoot: root,
					targetRuntime: "container",
					sourceDateEpoch: parseSourceDateEpoch("0"),
					containerBuild: async ({ service }) => {
						steps.push(service.name);
						if (service.name === "a") await Promise.resolve();
						steps.push(`end-${service.name}`);
						throw new Error(`failed-${service.name}`);
					},
				}),
			).rejects.toThrow("failed-a");
			expect(steps).toEqual([
				"a",
				"b",
				"end-b",
				"c",
				"end-c",
				"d",
				"end-d",
				"end-a",
			]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
	it.each([
		["single", null],
		["shared", null],
		["raw", null],
		["corrupt", "corrupt blob"],
		["size", "corrupt blob"],
		["diff", "rootfs diff ID"],
		["encoding", "unsupported filesystem layer encoding"],
	] as const)("verifies OCI layers (%s)", async (mode, error) => {
		const root = await mkdtemp(join(tmpdir(), "hobo-oci-archive-"));
		try {
			const archive = await archiveFixture(root, mode);
			const check = () => validateContainerArchive(archive);
			if (error) expect(check).toThrow(error);
			else expect(check).not.toThrow();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
	it("requires an actual container build context instead of manufacturing descriptor success", async () => {
		const root = await mkdtemp(join(tmpdir(), "hobo-container-context-"));
		const service = {
			name: "worker",
			language: "python",
			runtime: "container" as const,
			sourceRoot: "service",
			entrypoint: "service/app.py",
		};
		try {
			await writeBuildFixtureProject(root, { services: [service] });
			await runCodegen({ projectRoot: root, check: false });
			await expect(
				buildContainerImage({
					projectRoot: root,
					service,
					sourceDateEpoch: parseSourceDateEpoch("0"),
					fallbackReason: "declared-runtime: container",
				}),
			).rejects.toMatchObject({ code: "HOBO_BUILD_SOURCE_MISSING" });
			await mkdir(join(root, ".hobo/build"), { recursive: true });
			const previous = join(root, ".hobo/build/build-manifest.json");
			await writeFile(previous, "previous verified build");
			await expect(
				runBuild({
					json: true,
					projectRoot: root,
					targetRuntime: "container",
					sourceDateEpoch: parseSourceDateEpoch("0"),
				}),
			).rejects.toMatchObject({ code: "HOBO_BUILD_SOURCE_MISSING" });
			expect(await readFile(previous, "utf8")).toBe("previous verified build");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("passes normalized seconds to either container builder", async () => {
		const root = await mkdtemp(join(tmpdir(), "hobo-container-epoch-"));
		const previousPath = process.env.PATH;
		const previousBuilder = process.env.HOBO_CONTAINER_BUILDER;
		const previousMarker = process.env.HOBO_EPOCH_MARKER;
		const marker = join(root, "builder-was-called");
		const service = {
			name: "worker",
			language: "python",
			runtime: "container" as const,
			sourceRoot: "service",
			entrypoint: "service/app.py",
		};
		try {
			await mkdir(join(root, "service"));
			await writeFile(join(root, "service/Dockerfile"), "FROM scratch\n");
			for (const tool of ["docker", "buildctl"]) {
				await writeFile(
					join(root, tool),
					'#!/bin/sh\nprintf "%s\\n" "$@" > "$HOBO_EPOCH_MARKER"\nexit 1\n',
					{ mode: 0o755 },
				);
			}
			process.env.PATH = `${root}:${previousPath ?? ""}`;
			process.env.HOBO_CONTAINER_BUILDER = "docker";
			process.env.HOBO_EPOCH_MARKER = marker;
			for (const tool of ["docker", "buildctl"]) {
				process.env.HOBO_CONTAINER_BUILDER = tool;
				await expect(
					buildContainerImage({
						projectRoot: root,
						service,
						sourceDateEpoch: parseSourceDateEpoch(
							"2026-01-01T01:30:00.999+01:30",
						),
						fallbackReason: "declared-runtime: container",
					}),
				).rejects.toMatchObject({ code: "HOBO_BUILD_COMPONENTIZE_FAILED" });
				const args = await readFile(marker, "utf8");
				expect(args).toContain("SOURCE_DATE_EPOCH=1767225600");
				expect(args).toContain(
					"compression=gzip,compression-level=4,force-compression=true,rewrite-timestamp=true",
				);
			}
		} finally {
			if (previousPath === undefined) delete process.env.PATH;
			else process.env.PATH = previousPath;
			if (previousBuilder === undefined)
				delete process.env.HOBO_CONTAINER_BUILDER;
			else process.env.HOBO_CONTAINER_BUILDER = previousBuilder;
			if (previousMarker === undefined) delete process.env.HOBO_EPOCH_MARKER;
			else process.env.HOBO_EPOCH_MARKER = previousMarker;
			await rm(root, { recursive: true, force: true });
		}
	});
});
