import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { readsLiveTree } from "../lib/live-tree.mts";
import { loadReleaseOciManifest } from "../lib/release-oci-contract.mts";
import {
	dockerArchiveManifest,
	loadAssembledImage,
} from "../release/assemble-release-image.mts";
import { assemblyFromDockerBuild } from "../release/build-release-oci-image.mts";
import { RELEASE_RUNTIME_DIR } from "../release/build-release-runtime-image.mts";
import {
	assembleOciImage,
	ignored,
	layerCompression,
	parseDockerignore,
	planDockerfile,
	readBaseImage,
	UnsupportedDockerfile,
} from "../release/oci-assemble.mts";
import { RELEASE_SERVICE_IMAGES } from "../release/release-oci-affected.mts";

readsLiveTree(
	"apps/{ci,cli,mcp,site}/deploy/Dockerfile",
	"packages/{internal/runtime/wasm,sdk}/deploy/Dockerfile",
	"tools/schema-tools/deploy/Dockerfile",
	"packages/internal/fleet/authority/deploy/images/*/Dockerfile",
);

const root = join(import.meta.dirname, "..", "..");
const dirs: string[] = [];

function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "oci-assemble-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function sha256(data: Buffer | string): string {
	return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

type BlobRef = Readonly<{ digest: string; size: number }>;

function writeBlob(layout: string, data: Buffer | string): BlobRef {
	const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
	const digest = sha256(bytes);
	mkdirSync(join(layout, "blobs", "sha256"), { recursive: true });
	writeFileSync(join(layout, "blobs", "sha256", digest.slice(7)), bytes);
	return { digest, size: bytes.length };
}

function baseLayout(compressed = true): string {
	const work = scratch();
	const rootfs = join(work, "rootfs");
	mkdirSync(join(rootfs, "home", "runner"), { recursive: true });
	mkdirSync(join(rootfs, "usr", "bin"), { recursive: true });
	writeFileSync(join(rootfs, "usr", "bin", "tool"), "#!/bin/sh\n");
	const layerTar = join(work, "layer.tar");
	const tar = spawnSync("tar", [
		"-C",
		rootfs,
		compressed ? "-czf" : "-cf",
		layerTar,
		"home",
		"usr",
	]);
	expect(tar.status).toBe(0);
	const layout = join(work, "layout");
	const layer = writeBlob(layout, readFileSync(layerTar));
	const config = writeBlob(
		layout,
		JSON.stringify({
			architecture: "amd64",
			os: "linux",
			config: {
				User: "1000:1000",
				Env: ["PATH=/usr/bin:/bin"],
				WorkingDir: "/home/runner",
				Labels: { "base.label": "kept" },
			},
			rootfs: { type: "layers", diff_ids: [sha256("base")] },
			history: [{ created_by: "base" }],
		}),
	);
	const manifest = writeBlob(
		layout,
		JSON.stringify({
			schemaVersion: 2,
			mediaType: "application/vnd.oci.image.manifest.v1+json",
			config: {
				mediaType: "application/vnd.oci.image.config.v1+json",
				...config,
			},
			layers: [
				{
					mediaType: `application/vnd.oci.image.layer.v1.tar${compressed ? "+gzip" : ""}`,
					...layer,
				},
			],
		}),
	);
	writeFileSync(join(layout, "oci-layout"), '{"imageLayoutVersion":"1.0.0"}');
	writeFileSync(
		join(layout, "index.json"),
		JSON.stringify({
			schemaVersion: 2,
			manifests: [
				{
					mediaType: "application/vnd.oci.image.manifest.v1+json",
					...manifest,
				},
			],
		}),
	);
	return layout;
}

const DOCKERFILE = `# syntax=docker/dockerfile:1.19
ARG HOBO_TOOLCHAIN_IMAGE=base:local
ARG HOBO_RELEASE_VERSION=dev
FROM \${HOBO_TOOLCHAIN_IMAGE}
ENV NODE_ENV=production APP_HOME=/app
WORKDIR /app
USER root
RUN mkdir -p /var/lib/app/git && chown 1000:1000 /var/lib/app /var/lib/app/git
COPY --chown=1000:1000 app /app
ENV PATH="/app/bin:\${PATH}"
EXPOSE 8787
VOLUME ["/var/lib/app"]
USER 1000:1000
ARG HOBO_RELEASE_VERSION
LABEL org.opencontainers.image.version="\${HOBO_RELEASE_VERSION}"
HEALTHCHECK --interval=15s --timeout=4s --retries=3 \\
    CMD node -e 'process.exit(0)'
STOPSIGNAL SIGTERM
ENTRYPOINT ["node", "main.js"]
CMD []
`;

function context(): string {
	const dir = scratch();
	mkdirSync(join(dir, "app", "bin"), { recursive: true });
	mkdirSync(join(dir, "app", "dist", "test"), { recursive: true });
	writeFileSync(join(dir, "app", "main.js"), "console.log('hi')\n");
	writeFileSync(join(dir, "app", "main.js.map"), "{}");
	writeFileSync(join(dir, "app", "README.md"), "docs");
	writeFileSync(join(dir, "app", "dist", "test", "spec.js"), "spec");
	writeFileSync(join(dir, "app", "bin", "run"), "#!/bin/sh\n");
	chmodSync(join(dir, "app", "bin", "run"), 0o755);
	symlinkSync("run", join(dir, "app", "bin", "alias"));
	for (const path of [
		"app",
		"app/bin",
		"app/bin/run",
		"app/dist",
		"app/dist/test",
	])
		chmodSync(join(dir, path), 0o755);
	for (const path of [
		"app/main.js",
		"app/main.js.map",
		"app/README.md",
		"app/dist/test/spec.js",
	])
		chmodSync(join(dir, path), 0o644);
	writeFileSync(
		join(dir, ".dockerignore"),
		"*\n!app/\n!app/**\napp/**/*.map\napp/**/test/**\napp/**/README.md\n",
	);
	writeFileSync(join(dir, "Dockerfile"), DOCKERFILE);
	return dir;
}

function readLayout(layout: string) {
	const index = JSON.parse(readFileSync(join(layout, "index.json"), "utf8"));
	const blob = (digest: string) =>
		join(layout, "blobs", "sha256", digest.slice(7));
	const manifest = JSON.parse(
		readFileSync(blob(index.manifests[0].digest), "utf8"),
	);
	const config = JSON.parse(readFileSync(blob(manifest.config.digest), "utf8"));
	const appLayer = blob(manifest.layers.at(-1).digest);
	const listing = spawnSync("tar", ["--numeric-owner", "-tvzf", appLayer], {
		encoding: "utf8",
	});
	return { index, manifest, config, listing: listing.stdout };
}

async function assemble(
	ctx: string,
	base: string,
	cache?: string,
	stageLayout: (ref: string) => string | undefined = () => undefined,
) {
	const outDir = join(scratch(), "out");
	const image = await assembleOciImage({
		dockerfile: join(ctx, "Dockerfile"),
		buildArgs: new Map([["HOBO_RELEASE_VERSION", "1.2.3"]]),
		labels: new Map([["io.hobo.release.image", "test"]]),
		baseLayout: base,
		contextDir: ctx,
		outDir,
		refName: "test-image:candidate",
		cache: { dir: cache ?? scratch() },
		created: "2026-12-07T00:00:00.000Z",
		stageLayout,
	});
	return { image, outDir, ...readLayout(outDir) };
}

describe("oci-assemble", () => {
	it("assembles an image over an uncompressed base layer exported by Docker", async () => {
		const compressed = await assemble(context(), baseLayout());
		const uncompressed = await assemble(context(), baseLayout(false));
		expect(uncompressed.config.config).toEqual(compressed.config.config);
		expect(uncompressed.listing).toEqual(compressed.listing);
		expect(
			dockerArchiveManifest(uncompressed.outDir, "test:candidate"),
		).toEqual({
			Config: `blobs/${uncompressed.image.config.replace(":", "/")}`,
			RepoTags: ["test:candidate"],
			Layers: uncompressed.manifest.layers.map(
				({ digest }: BlobRef) => `blobs/${digest.replace(":", "/")}`,
			),
		});
	});

	it("loads the backend's archive first and requires the matching image identity", async () => {
		const { image, outDir } = await assemble(context(), baseLayout(false));
		const ref = "test:candidate";
		const formats = ["legacy", "slim", "full"];
		const drivers = [
			{ status: "Backing Filesystem extfs", order: formats },
			{ status: "", order: formats },
			{
				status: "driver-type io.containerd.snapshotter.v1",
				order: ["slim", "full", "legacy"],
			},
		];
		for (const { status, order } of drivers) {
			for (const accepts of [...formats, "none"]) {
				const attempts: string[] = [];
				const loaded = loadAssembledImage(
					outDir,
					ref,
					image,
					status,
					(dir, members, loadedRef, expected) => {
						const format = members.includes("manifest.json")
							? "legacy"
							: members.includes(".")
								? "full"
								: "slim";
						expect(dir).toBe(outDir);
						expect(loadedRef).toBe(ref);
						expect(expected).toBe(
							format === "legacy" ? image.config : image.digest,
						);
						attempts.push(format);
						return format === accepts;
					},
				);
				expect(loaded).toBe(accepts !== "none");
				expect(attempts).toEqual(
					accepts === "none"
						? order
						: order.slice(0, order.indexOf(accepts) + 1),
				);
			}
		}
	});

	it("applies Dockerfile metadata the way docker build does", async () => {
		const { config, index } = await assemble(context(), baseLayout());
		expect(config.config).toMatchObject({
			User: "1000:1000",
			WorkingDir: "/app",
			Entrypoint: ["node", "main.js"],
			Cmd: [],
			ExposedPorts: { "8787/tcp": {} },
			Volumes: { "/var/lib/app": {} },
			StopSignal: "SIGTERM",
			Healthcheck: {
				Test: ["CMD-SHELL", "node -e 'process.exit(0)'"],
				Interval: 15e9,
				Timeout: 4e9,
				Retries: 3,
			},
			Labels: {
				"base.label": "kept",
				"io.hobo.release.image": "test",
				"org.opencontainers.image.version": "1.2.3",
			},
		});
		expect(config.config.Env).toEqual([
			"PATH=/app/bin:/usr/bin:/bin",
			"NODE_ENV=production",
			"APP_HOME=/app",
		]);
		expect(config.rootfs.diff_ids).toHaveLength(2);
		expect(index.manifests[0].annotations).toEqual({
			"io.containerd.image.name": "docker.io/library/test-image:candidate",
			"org.opencontainers.image.ref.name": "candidate",
		});
		expect(index.manifests[0].platform).toEqual({
			architecture: "amd64",
			os: "linux",
		});
	});

	it("writes one app layer with docker's owners and the .dockerignore applied", async () => {
		const { listing } = await assemble(context(), baseLayout());
		const rows = listing
			.trim()
			.split("\n")
			.map((line) => {
				const cols = line.split(/\s+/u);
				return `${cols[0]} ${cols[1]} ${cols.slice(5).join(" ")}`;
			});
		expect(rows).toEqual([
			"drwxr-xr-x 1000/1000 app/",
			"drwxr-xr-x 0/0 var/",
			"drwxr-xr-x 0/0 var/lib/",
			"drwxr-xr-x 1000/1000 var/lib/app/",
			"drwxr-xr-x 1000/1000 var/lib/app/git/",
			"drwxr-xr-x 1000/1000 app/bin/",
			"lrwxrwxrwx 1000/1000 app/bin/alias -> run",
			"-rwxr-xr-x 1000/1000 app/bin/run",
			"drwxr-xr-x 1000/1000 app/dist/",
			"drwxr-xr-x 1000/1000 app/dist/test/",
			"-rw-r--r-- 1000/1000 app/main.js",
		]);
	});

	it.each([
		[
			"/srv/tools",
			[
				"node_modules/vendor/index.js",
				"node_modules/@hobo/internal/index.js",
				"node_modules/@hobo-labs/sdk/index.js",
				"main.js",
			],
		],
		[
			"/plugins",
			[
				"wasm/node_modules/vendor/index.js",
				"wasm/index.js",
				"secret/index.js",
				"secret/node_modules/vendor/index.js",
			],
		],
		["/site/dist", ["_astro/script.js", "examples/worker.wasm", "index.html"]],
		["/sdk/artifacts", ["one.tgz", "two.tgz", "MANIFEST.json"]],
	] as const)("isolates edits under %s", async (dest, paths) => {
		const ctx = scratch();
		const base = baseLayout();
		const cache = scratch();
		writeFileSync(join(ctx, "Dockerfile"), `FROM base\nCOPY payload ${dest}\n`);
		for (const path of paths) {
			const file = join(ctx, "payload", path);
			mkdirSync(join(file, ".."), { recursive: true });
			writeFileSync(file, "initial");
		}
		let previous = (await assemble(ctx, base, cache)).image;
		expect(previous.layers.length).toBeGreaterThanOrEqual(paths.length);
		const changed = new Set<number>();
		for (const path of paths) {
			writeFileSync(join(ctx, "payload", path), "updated payload");
			const next = (await assemble(ctx, base, cache)).image;
			const edits = next.layers.flatMap((layer, i) =>
				layer.digest === previous.layers[i]?.digest ? [] : [i],
			);
			expect(edits).toHaveLength(1);
			for (const index of edits) changed.add(index);
			previous = next;
		}
		expect(changed.size).toBe(paths.length);
	});

	it("bounds package layers and preserves hard links between packages", async () => {
		const ctx = context();
		const base = baseLayout();
		const cache = scratch();
		const scope = join(ctx, "app/node_modules/@hobo");
		for (let i = 0; i < 40; i++) {
			const dir = join(scope, String(i));
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "index.js"), String(i));
		}
		const first = await assemble(ctx, base, cache);
		expect(first.image.layers).toHaveLength(23);
		writeFileSync(join(scope, "39/index.js"), "changed");
		const edit = await assemble(ctx, base, cache);
		expect(
			edit.image.layers.filter(
				(layer, i) => layer.digest !== first.image.layers[i]?.digest,
			),
		).toHaveLength(1);
		linkSync(join(scope, "0/index.js"), join(scope, "1/linked.js"));
		expect((await assemble(ctx, base, cache)).image.layers).toHaveLength(1);
	});

	it("applies the last matching ancestor rule and handles optional globstar directories", () => {
		const rules = parseDockerignore(
			"**/hidden\n!app/**\napp/**/temp/**\n!app/**/temp/keep\n**/*.map",
		);
		for (const path of [
			"hidden",
			"hidden/child",
			"app/temp/lost",
			"app/a/temp/lost",
			"app/a/temp/keep/a.map",
			"a.map",
		])
			expect(ignored(rules, path), path).toBe(true);
		for (const path of [
			"app/hidden",
			"app/a/temp/keep",
			"app/temp/keep/a.js",
			"app/tempfile",
			"a.js",
		])
			expect(ignored(rules, path), path).toBe(false);
	});

	it("limits faster compression to large plugin dependency trees", () => {
		const file = {
			type: "file",
			path: "plugins/wasm/node_modules/sdk/tool",
			size: 64 * 1024 * 1024,
		} as const;
		const second = { ...file, path: `${file.path}2` };
		expect(layerCompression([file, second])).toBe(4);
		const larger = { ...second, size: second.size + 1 };
		expect(layerCompression([file, larger])).toBe(2);
		for (const path of [
			"plugins/wasm/data",
			"plugins/wasm/node_modules2/data",
			"site/dist/tool.wasm",
			"app/node_modules/sdk/tool",
		]) {
			expect(layerCompression([file, { ...larger, path }])).toBe(4);
		}
	});

	it("reuses site archives and WebAssembly after a page edit in manifest order", async () => {
		const ctx = scratch();
		const base = baseLayout();
		const cache = scratch();
		const dist = join(ctx, "dist");
		mkdirSync(join(dist, "_astro"), { recursive: true });
		writeFileSync(join(ctx, "Dockerfile"), "FROM base\nCOPY dist /site/dist\n");
		for (const path of [
			"_astro/index.js",
			"index.html",
			"app.wasm",
			"runtime.tar.xz",
		])
			writeFileSync(join(dist, path), Buffer.alloc(1024 * 64));
		const archive = Buffer.alloc(5 * 1024 * 1024, 42);
		writeFileSync(join(dist, "examples.zip"), archive);
		const cold = await assemble(ctx, base, cache);
		expect(cold.image.layers).toHaveLength(4);
		const packed = cold.image.layers.find((layer) => layer.size > 4096);
		if (!packed) throw new Error("Missing site archive layer");
		const bytes = readFileSync(
			join(cold.outDir, "blobs", "sha256", packed.digest.slice(7)),
		);
		expect(sha256(bytes)).toBe(packed.digest);
		const tar = gunzipSync(bytes);
		expect(sha256(tar)).toBe(packed.diffId);
		expect(tar.includes(archive)).toBe(true);
		expect(cold.config.rootfs.diff_ids.slice(-4)).toEqual(
			cold.image.layers.map((l) => l.diffId),
		);
		expect(packed.size).toBeLessThan(128 * 1024);
		expect((await assemble(ctx, base, cache)).image).toEqual(cold.image);
		writeFileSync(join(dist, "index.html"), "updated");
		const edit = await assemble(ctx, base, cache);
		expect(edit.image.layers.slice(0, -1)).toEqual(
			cold.image.layers.slice(0, -1),
		);
		expect(edit.image.layers.at(-1)).not.toEqual(cold.image.layers.at(-1));
	});

	it("inherits the CLI filesystem without scanning or appending an empty MCP layer", async () => {
		const ctx = context();
		const cli = await assemble(ctx, baseLayout());
		const cache = scratch();
		writeFileSync(
			join(ctx, "Dockerfile"),
			'FROM cli\nLABEL revision=next\nVOLUME ["/data"]\nENTRYPOINT ["hobo-mcp"]\n',
		);
		const mcp = await assemble(ctx, cli.outDir, cache);
		expect(mcp.config.config.Entrypoint).toEqual(["hobo-mcp"]);
		expect(mcp.config.config.Labels.revision).toBe("next");
		expect(mcp.config.rootfs).toEqual(cli.config.rootfs);
		expect(mcp.manifest.layers).toEqual(cli.manifest.layers);
		expect(mcp.image.layers).toEqual([]);
		expect(readdirSync(cache)).toEqual([]);
	});

	it("stores SDK tarballs across gzip members and reuses them across metadata changes", async () => {
		const ctx = scratch();
		const base = baseLayout();
		const cache = scratch();
		const artifacts = join(ctx, "artifacts");
		mkdirSync(artifacts);
		writeFileSync(
			join(ctx, "Dockerfile"),
			"FROM base\nCOPY artifacts /sdk/artifacts\n",
		);
		const packed = gzipSync(Buffer.alloc(5 * 1024 * 1024), { level: 0 });
		writeFileSync(join(artifacts, "package.tgz"), packed);
		writeFileSync(join(artifacts, "MANIFEST.json"), "{}");
		const sdk = await assemble(ctx, base, cache);
		const layer = sdk.image.layers[0];
		expect(layer?.size).toBeGreaterThan(packed.length);
		const bytes = readFileSync(
			join(
				sdk.outDir,
				"blobs",
				"sha256",
				sdk.manifest.layers.at(-2).digest.slice(7),
			),
		);
		expect(sha256(bytes)).toBe(layer?.digest);
		const tar = gunzipSync(bytes);
		expect(sha256(tar)).toBe(layer?.diffId);
		expect(tar.includes(packed)).toBe(true);
		expect((await assemble(ctx, base, cache)).image.digest).toBe(
			sdk.image.digest,
		);
		writeFileSync(join(artifacts, "other.txt"), "additional payload");
		const mixed = await assemble(ctx, base, cache);
		expect(mixed.image.layers[0]).toEqual(layer);
		expect(mixed.image.layers[1]).not.toEqual(sdk.image.layers[1]);
	});

	it("invalidates only the changed app or dependency layer and preserves cross-layer hard links", async () => {
		const ctx = context();
		const base = baseLayout();
		const cache = scratch();
		const modules = join(ctx, "app", "node_modules");
		mkdirSync(modules);
		const pkg = join(modules, "pkg.js");
		writeFileSync(pkg, "v1");
		const first = await assemble(ctx, base, cache);
		expect(first.image.layers).toHaveLength(2);
		expect(first.config.rootfs.diff_ids.slice(-2)).toEqual(
			first.image.layers.map((layer) => layer.diffId),
		);
		expect(
			first.manifest.layers.slice(-2).map((layer: BlobRef) => layer.digest),
		).toEqual(first.image.layers.map((layer) => layer.digest));
		expect((await assemble(ctx, base, cache)).image.digest).toBe(
			first.image.digest,
		);
		writeFileSync(join(ctx, "app", "main.js"), "changed");
		const edit = await assemble(ctx, base, cache);
		expect(edit.image.layers[0]).toEqual(first.image.layers[0]);
		expect(edit.image.layers[1]).not.toEqual(first.image.layers[1]);
		writeFileSync(pkg, "v2");
		const updated = await assemble(ctx, base, cache);
		expect(updated.image.layers[0]).not.toEqual(edit.image.layers[0]);
		expect(updated.image.layers[1]).toEqual(edit.image.layers[1]);
		linkSync(pkg, join(ctx, "app", "linked.js"));
		expect((await assemble(ctx, base, cache)).image.layers).toHaveLength(1);
	});

	it("merges directories but defers overlapping files to Docker", async () => {
		const ctx = context();
		const base = baseLayout();
		const cache = scratch();
		const overlay = join(ctx, "overlay", "node_modules");
		mkdirSync(overlay, { recursive: true });
		writeFileSync(join(ctx, ".dockerignore"), "");
		writeFileSync(
			join(ctx, "Dockerfile"),
			"FROM base\nWORKDIR /app\nCOPY app /app\nCOPY overlay /app\n",
		);
		writeFileSync(join(overlay, "pkg.js"), "first");
		expect((await assemble(ctx, base, cache)).image.layers).toHaveLength(2);
		writeFileSync(join(ctx, "overlay", "main.js"), "second");
		await expect(assemble(ctx, base, cache)).rejects.toBeInstanceOf(
			UnsupportedDockerfile,
		);
	});

	it("is deterministic, reuses a cached layer, and rebuilds when a file changes", async () => {
		const ctx = context();
		const base = baseLayout();
		const cache = scratch();
		const first = await assemble(ctx, base, cache);
		const second = await assemble(ctx, base, cache);
		expect(second.image.digest).toBe(first.image.digest);
		expect(
			readdirSync(cache).some((name) => name.startsWith("base-dirs-")),
		).toBe(true);
		writeFileSync(join(ctx, "app", "main.js"), "console.log('changed')\n");
		utimesSync(
			join(ctx, "app", "main.js"),
			new Date(0),
			new Date(1_000_000_000),
		);
		const third = await assemble(ctx, base, cache);
		expect(third.image.layers[0]?.diffId).not.toBe(
			first.image.layers[0]?.diffId,
		);
	});

	it("hands Dockerfiles it cannot reproduce back to docker build", async () => {
		for (const text of [
			"FROM base\nRUN apt-get install -y curl\n",
			"FROM base\nCOPY --link app /app\n",
			"FROM base\nUSER runner\nWORKDIR /srv\n",
		]) {
			const ctx = context();
			writeFileSync(join(ctx, "Dockerfile"), text);
			await expect(assemble(ctx, baseLayout())).rejects.toBeInstanceOf(
				UnsupportedDockerfile,
			);
		}
		const ctx = context();
		writeFileSync(join(ctx, "Dockerfile"), "FROM base\nCOPY app /home\n");
		await expect(assemble(ctx, baseLayout())).rejects.toThrow(/existing home/u);
	});

	it("copies a path out of an assembled stage image, keeping hard links", async () => {
		const base = baseLayout();
		const cliContext = context();
		linkSync(
			join(cliContext, "app", "main.js"),
			join(cliContext, "app", "copy.js"),
		);
		const cli = await assemble(cliContext, base);
		const mcp = context();
		writeFileSync(
			join(mcp, "Dockerfile"),
			"ARG CLI=cli:candidate\nFROM ${CLI} AS cli\nFROM base\nUSER root\nCOPY --from=cli --chown=2000:2000 /app /srv/app\n",
		);
		const cache = scratch();
		const refs: string[] = [];
		const stageLayout = (ref: string) => {
			refs.push(ref);
			return ref === "cli:candidate" ? cli.outDir : undefined;
		};
		const first = await assemble(mcp, base, cache, stageLayout);
		expect(refs).toEqual(["cli:candidate"]);
		const rows = first.listing
			.trim()
			.split("\n")
			.map((line) => {
				const cols = line.split(/\s+/u);
				return `${cols[0]} ${cols[1]} ${cols.slice(5).join(" ")}`;
			});
		expect(rows).toEqual([
			"drwxr-xr-x 2000/2000 srv/",
			"drwxr-xr-x 2000/2000 srv/app/",
			"drwxr-xr-x 2000/2000 srv/app/bin/",
			"lrwxrwxrwx 2000/2000 srv/app/bin/alias -> run",
			"-rwxr-xr-x 2000/2000 srv/app/bin/run",
			"-rw-r--r-- 2000/2000 srv/app/copy.js",
			"drwxr-xr-x 2000/2000 srv/app/dist/",
			"drwxr-xr-x 2000/2000 srv/app/dist/test/",
			"hrw-r--r-- 2000/2000 srv/app/main.js link to srv/app/copy.js",
		]);
		const contents = spawnSync(
			"tar",
			[
				"-xzOf",
				join(
					first.outDir,
					"blobs",
					"sha256",
					first.manifest.layers.at(-1).digest.slice(7),
				),
				"srv/app/copy.js",
			],
			{ encoding: "utf8" },
		);
		expect(contents.stdout).toBe("console.log('hi')\n");
		const second = await assemble(mcp, base, cache, stageLayout);
		expect(second.image.digest).toBe(first.image.digest);
		expect(
			readdirSync(cache).some((name) => name.startsWith("stage-sha256-")),
		).toBe(true);
		await expect(
			assemble(mcp, base, scratch(), () => undefined),
		).rejects.toThrow(/needs an assembled cli:candidate layout/u);
		await expect(
			assemble(mcp, base, scratch(), () => baseLayout()),
		).rejects.toThrow(/does not extend the toolchain image/u);
	});

	it("reuses the stage layer when the copy reproduces it byte for byte", async () => {
		const base = baseLayout();
		const cache = scratch();
		const cliContext = context();
		writeFileSync(
			join(cliContext, "Dockerfile"),
			"FROM base\nUSER root\nCOPY --chown=1000:1000 app /app\n",
		);
		const cli = await assemble(cliContext, base, cache);
		const mcp = context();
		writeFileSync(
			join(mcp, "Dockerfile"),
			'FROM cli AS cli\nFROM base\nUSER root\nCOPY --from=cli --chown=1000:1000 /app /app\nENTRYPOINT ["mcp"]\n',
		);
		const copied = await assemble(mcp, base, cache, () => cli.outDir);
		expect(copied.image.layers).toEqual(cli.image.layers);
		expect(copied.image.digest).not.toBe(cli.image.digest);
		expect(copied.config.config.Entrypoint).toEqual(["mcp"]);
		const changed = context();
		writeFileSync(
			join(changed, "Dockerfile"),
			"FROM cli AS cli\nFROM base\nUSER root\nCOPY --from=cli --chown=1000:1001 /app /app\n",
		);
		const rebuilt = await assemble(changed, base, cache, () => cli.outDir);
		expect(rebuilt.image.layers[0]?.digest).not.toBe(
			cli.image.layers[0]?.digest,
		);
		expect(rebuilt.listing).toMatch(/1000\/1001 .* app\/main\.js/u);
	});

	it("refuses a layout whose index names a blob digest outside blobs/sha256", () => {
		const layout = scratch();
		writeFileSync(
			join(layout, "index.json"),
			JSON.stringify({ manifests: [{ digest: "sha256:../../../escape" }] }),
		);
		expect(() => readBaseImage(layout)).toThrow(/malformed blob digest/u);
	});

	it("matches .dockerignore exclusions, negations and parent directories", () => {
		const rules = parseDockerignore(
			"*\n!app/\n!app/**\napp/**/*.map\napp/**/test/**\n",
		);
		expect(ignored(rules, "Dockerfile")).toBe(true);
		expect(ignored(rules, "app")).toBe(false);
		expect(ignored(rules, "app/dist/x.js")).toBe(false);
		expect(ignored(rules, "app/dist/x.js.map")).toBe(true);
		expect(ignored(rules, "app/a/test/b/c.js")).toBe(true);
	});

	it("parses every release Dockerfile or rejects it as unsupported", () => {
		for (const { id, dockerfile } of [
			...loadReleaseOciManifest(root).images,
			...RELEASE_SERVICE_IMAGES,
			{
				id: "hobo-runtime",
				dockerfile: join(RELEASE_RUNTIME_DIR, "Dockerfile"),
			},
		]) {
			const text = readFileSync(join(root, dockerfile), "utf8");
			try {
				const plan = planDockerfile(
					text,
					new Map([
						["HOBO_TOOLCHAIN_IMAGE", "toolchain:x"],
						["HOBO_CLI_CANDIDATE", "cli:x"],
					]),
				);
				expect(plan.stages.get("")).toBe(
					id === "hobo-mcp" ? "cli:x" : "toolchain:x",
				);
			} catch (error) {
				expect(error).toBeInstanceOf(UnsupportedDockerfile);
			}
		}
	});

	it("derives the assembly from the docker build arguments", () => {
		expect(
			assemblyFromDockerBuild("hobo-cli", "toolchain:x", [
				"build",
				"-f",
				"/repo/Dockerfile",
				"--build-arg",
				"HOBO_TOOLCHAIN_IMAGE=toolchain:x",
				"--label",
				"a=b=c",
				"-t",
				"hobo-cli:candidate",
				"/stage",
			]),
		).toEqual({
			imageId: "hobo-cli",
			dockerfile: "/repo/Dockerfile",
			contextDir: "/stage",
			toolchainRef: "toolchain:x",
			candidateRef: "hobo-cli:candidate",
			buildArgs: { HOBO_TOOLCHAIN_IMAGE: "toolchain:x" },
			labels: { a: "b=c" },
		});
	});
});
