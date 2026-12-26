import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	ArtifactKind,
	ArtifactRefSchema,
	type BuildManifestRecord,
	type Digest,
} from "@hobo/cd-core";
import { writeBuildManifest } from "@hobo/cd-core/builds";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ensureAsset } from "../src/assets.mts";
import {
	type Run,
	requireDigestPreservingStore,
	requireSupportedHost,
} from "../src/host.mts";
import type { ImageIds } from "../src/prepare-images.mts";
import { type ImageName, imageNames, type Release } from "../src/release.ts";
import { restoreBundle, retainBundle } from "../src/retained-bundle.mts";
import {
	createStore,
	requireDigest,
	withStoreReader,
	withStoreWriter,
} from "../src/retained-store.mts";
import { storeLocation } from "../src/store-location.mts";

const revision = "a".repeat(40);
const sha256 = (content: string) =>
	createHash("sha256").update(content).digest("hex");
const idOf = (name: ImageName) => `sha256:${sha256(name)}`;
const asset = (name: string, content: string) => ({
	name,
	bytes: content.length,
	sha256: sha256(content),
	url: `https://upstream.invalid/${name}`,
});
const release: Release = {
	repository: "https://upstream.invalid/nod.git",
	revision,
	tree: "b".repeat(40),
	images: {
		server: `nod-server:${revision}`,
		workspace: `nod-workspace:${revision}`,
		browser: `nod-browser:${revision}`,
		node: `node:24@${idOf("node")}`,
		postgres: `postgres:17@${idOf("postgres")}`,
		inference: `registry.invalid:5000/llama@${idOf("inference")}`,
	},
	proxy: asset("docker-proxy.mjs", "fixture proxy"),
	model: asset("model.gguf", "fixture model"),
};
const images = Object.fromEntries(
	imageNames.map((name) => [name, idOf(name)]),
) as ImageIds;

let root: string;
let storeRoot: string;
let bundle: Digest;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "nod-retained-"));
	storeRoot = join(root, "store");
	await createStore(storeRoot);
	bundle = await retain();
});

afterEach(async () => {
	vi.unstubAllGlobals();
	await rm(root, { recursive: true, force: true });
});

async function imageArchive(
	path: string,
	name: ImageName,
	architecture = "amd64",
) {
	const directory = await mkdtemp(join(root, "image-"));
	const config = JSON.stringify({
		os: "linux",
		architecture,
		config: { Labels: { "org.opencontainers.image.revision": revision } },
	});
	const configPath = `blobs/sha256/${sha256(config)}`;
	await mkdir(join(directory, "blobs/sha256"), { recursive: true });
	await writeFile(join(directory, configPath), config);
	await writeFile(
		join(directory, "manifest.json"),
		JSON.stringify([{ Config: configPath }]),
	);
	await writeFile(
		join(directory, "index.json"),
		JSON.stringify({ manifests: [{ digest: idOf(name) }] }),
	);
	tar("--create", "--file", path, "--directory", directory, ".");
	return path;
}

function tar(...args: string[]) {
	const paths = args.map((arg) =>
		/^(index\.json|manifest\.json|blobs\/)/u.test(arg) ? `./${arg}` : arg,
	);
	const result = spawnSync("tar", paths, { encoding: "utf8" });
	if (result.status !== 0) throw new Error(result.stderr);
	return result.stdout.trim();
}

function dockerHost(present: readonly ImageName[] = []) {
	const loaded = new Set(present);
	const mutations: string[] = [];
	const run: Run = async (command, ...args) => {
		if (command === "tar") return tar(...args);
		const [verb] = args;
		if (verb === "image") {
			const name = imageNames.find(
				(candidate) => release.images[candidate] === args.at(-1),
			);
			if (!name || !loaded.has(name)) throw new Error("No such image");
			return `linux/amd64 ${idOf(name)} ${revision}`;
		}
		mutations.push(args.join(" "));
		if (verb === "load") {
			const index = JSON.parse(tar("-xOf", args.at(-1) ?? "", "index.json"));
			const name = imageNames.find(
				(candidate) => idOf(candidate) === index.manifests[0].digest,
			);
			if (name) loaded.add(name);
		}
		return "";
	};
	return { run, mutations };
}

async function retain(
	source = "fixture source",
	failedImage?: ImageName,
): Promise<Digest> {
	const scratch = await mkdtemp(join(root, "retain-"));
	await mkdir(join(scratch, "src"));
	await writeFile(join(scratch, "nod.tar"), source);
	await writeFile(join(scratch, "src/LICENSE"), "fixture license");
	await writeFile(join(scratch, "src/NOTICE"), "fixture notice");
	const paths = {
		proxy: join(scratch, "proxy"),
		model: join(scratch, "model"),
	};
	await writeFile(paths.proxy, "fixture proxy", { mode: 0o644 });
	await writeFile(paths.model, "fixture model", { mode: 0o644 });
	const archives = await mkdtemp(join(root, "saved-"));
	for (const name of imageNames)
		await imageArchive(join(archives, `${name}.tar`), name);
	const run: Run = async (command, ...args) => {
		if (command === "tar") return tar(...args);
		const [verb, , output = ""] = args;
		if (verb === "save") {
			const name = output.split("/").at(-1) ?? "";
			if (name === `${failedImage}.tar`) throw new Error("Disk full");
			spawnSync("cp", [join(archives, name), output]);
		}
		return "";
	};
	const retained = await withStoreWriter(storeRoot, (store) =>
		retainBundle(run, store, scratch, release, images, paths, 0, 4096),
	);
	return retained.bundle;
}

async function restore(host: ReturnType<typeof dockerHost>, wanted = bundle) {
	const home = await mkdtemp(join(root, "home-"));
	const directories = {
		proxy: join(home, "proxy"),
		model: join(home, "model"),
	};
	await mkdir(directories.proxy);
	await mkdir(directories.model);
	const attempt = () =>
		withStoreWriter(storeRoot, async (store) =>
			restoreBundle(
				host.run,
				store,
				await mkdtemp(join(home, "staging-")),
				release,
				wanted,
				directories,
			),
		);
	return { directories, attempt };
}

async function altered(change: (manifest: BuildManifestRecord) => void) {
	return withStoreWriter(storeRoot, async (store) => {
		const manifest = await store.manifest(bundle);
		change(manifest);
		const { digest } = await store.put(
			writeBuildManifest(manifest),
			"manifest.json",
			ArtifactKind.STATIC_ASSETS,
		);
		return requireDigest(digest, "altered bundle");
	});
}

async function uniqueBlobOf(image: ImageName) {
	return withStoreWriter(storeRoot, async (store) => {
		const { artifacts } = await store.manifest(bundle);
		const prefix = `${image}.tar/`;
		const otherArtifactDigests = new Set(
			artifacts
				.filter(({ name }) => !name.startsWith(prefix))
				.map(({ digest }) => digest),
		);
		const part = artifacts.find(
			({ name, digest }) =>
				name.startsWith(prefix) && !otherArtifactDigests.has(digest),
		);
		if (!part) throw new Error(`No unique part of ${image}.tar in the bundle.`);
		const hex = part.digest.replace("sha256:", "");
		return join(storeRoot, "blobs/sha256", hex.slice(0, 2), hex);
	});
}

async function expectRefusal(wanted: Digest, message: RegExp) {
	const host = dockerHost();
	const { attempt, directories } = await restore(host, wanted);
	await expect(attempt()).rejects.toThrow(message);
	expect(host.mutations).toEqual([]);
	expect(await readdir(directories.proxy)).toEqual([]);
	expect(await readdir(directories.model)).toEqual([]);
}

it("gives two fresh hosts the same digests after the upstream URLs expire", async () => {
	const upstream = vi.fn(async () => new Response(null, { status: 410 }));
	vi.stubGlobal("fetch", upstream);
	await expect(ensureAsset(release.proxy, root, false)).rejects.toThrow(
		/--store and --bundle/u,
	);
	upstream.mockClear();

	const first = await (await restore(dockerHost())).attempt();
	const host = dockerHost();
	const { attempt, directories } = await restore(host);
	const second = await attempt();
	expect(second.images).toEqual(images);
	expect(second.images).toEqual(first.images);
	expect(second).toMatchObject({ bundle, loaded: 6, reused: 0 });
	expect(second.bytes).toBeGreaterThan(0);
	expect(
		await readFile(join(directories.proxy, release.proxy.name), "utf8"),
	).toBe("fixture proxy");
	expect(
		await readFile(join(directories.model, release.model.name), "utf8"),
	).toBe("fixture model");
	expect(upstream).not.toHaveBeenCalled();

	const loads = host.mutations.length;
	const warm = await attempt();
	expect(warm).toMatchObject({ images, loaded: 0, reused: 6 });
	expect(warm.bytes).toBeLessThan(second.bytes);
	expect(host.mutations).toHaveLength(loads);
});

it("refuses an image archive built for another architecture", async () => {
	const archive = await imageArchive(join(root, "arm.tar"), "server", "arm64");
	const { digest } = await withStoreWriter(storeRoot, async (store) =>
		store.put(await readFile(archive), "arm", ArtifactKind.OCI_IMAGE),
	);
	const wrong = await altered((manifest) => {
		manifest.artifacts = manifest.artifacts.filter(
			({ name }) => !name.startsWith("server.tar/"),
		);
		manifest.artifacts.push(
			create(ArtifactRefSchema, {
				name: "server.tar/0000",
				kind: ArtifactKind.OCI_IMAGE,
				digest,
				coordinate: `store://filesystem/${digest}`,
				ecosystem: "store",
			}),
		);
	});
	await expectRefusal(wrong, /server image is for linux\/arm64/u);
});

it("reports an arm64 bundle as unavailable", async () => {
	await expectRefusal(
		await altered((manifest) => {
			manifest.labels.platform = "linux/arm64";
		}),
		/arm64, which is unavailable/u,
	);
});

it.each<[string, RegExp, (manifest: BuildManifestRecord) => void]>([
	[
		"provenance",
		/no provenance/u,
		(manifest) => {
			manifest.provenance = [];
		},
	],
	[
		"a license",
		/does not include LICENSE/u,
		(manifest) => {
			manifest.artifacts = manifest.artifacts.filter(
				({ name }) => !name.startsWith("LICENSE/"),
			);
		},
	],
	[
		"a statement about this release",
		/provenance does not cover/u,
		(manifest) => {
			const [reference] = manifest.provenance;
			const notice = manifest.artifacts.find(({ name }) =>
				name.startsWith("NOTICE/"),
			);
			if (reference && notice) reference.statementDigest = notice.digest;
		},
	],
	[
		"the approved upstream image digest",
		/approved node image/u,
		(manifest) => {
			const image = manifest.artifacts.find(
				({ name }) => name === "image/node",
			);
			if (image) image.digest = idOf("server");
		},
	],
	[
		"every part of an archive",
		/every part of server\.tar/u,
		(manifest) => {
			manifest.artifacts = manifest.artifacts.filter(
				({ name }) => name !== "server.tar/0001",
			);
		},
	],
	[
		"the approved revision",
		/different Nod release/u,
		(manifest) => {
			if (manifest.source) manifest.source.commit = "c".repeat(40);
		},
	],
])("refuses a bundle without %s", async (_missing, message, change) => {
	await expectRefusal(await altered(change), message);
});

it("refuses damaged and missing files before changing the host", async () => {
	const blob = await uniqueBlobOf("inference");
	const original = await readFile(blob);
	await writeFile(blob, "damaged");
	await expectRefusal(bundle, /artifact-corrupt/u);
	await rm(blob);
	await expectRefusal(bundle, /retained copy of inference\.tar is missing/u);
	await writeFile(blob, original);
	const { attempt } = await restore(dockerHost());
	expect((await attempt()).loaded).toBe(6);
});

it("keeps a bundle until its last restorable backup is released", async () => {
	const other = await retain("another source archive");
	const backup = requireDigest(`sha256:${"d".repeat(64)}`, "backup");
	await withStoreWriter(storeRoot, async (store) => {
		await store.pin(bundle, backup);
		await expect(store.forget(bundle)).rejects.toThrow(/restorable backup/u);
		await store.forget(other);
		await store.verifyBlobs(bundle);
		await expect(store.pin(other, backup)).rejects.toThrow(/Retain this/u);
	});
	const later = await retain("a later source archive");
	await withStoreWriter(storeRoot, async (store) => {
		await store.release(backup);
		expect(await store.forget(bundle)).toBeGreaterThan(0);
		await expect(store.manifest(bundle)).rejects.toThrow(/missing/u);
		await store.verifyBlobs(later);
		expect((await store.state()).bundles).toEqual(new Set([later]));
	});
});

it("lists a bundle and the backup that needs it from the command line", async () => {
	const backup = `sha256:${"d".repeat(64)}`;
	const retained = (...args: string[]) =>
		spawnSync(
			process.execPath,
			["src/retained.mts", ...args, "--store", storeRoot, "--external-store"],
			{ cwd: join(import.meta.dirname, ".."), encoding: "utf8" },
		).stdout;
	retained("keep", "--bundle", bundle, "--backup", backup);
	expect(retained("list")).toBe(`${bundle}\n  backup ${backup}\n`);
});

it("leaves nothing behind when a bundle cannot be completed", async () => {
	const files = async () =>
		(await readdir(join(storeRoot, "blobs"), { recursive: true })).filter(
			(path) => path.length > 64,
		);
	const before = await files();
	await expect(retain("an unfinished source", "postgres")).rejects.toThrow(
		/Disk full/u,
	);
	expect((await files()).sort()).toEqual(before.sort());
	await withStoreReader(storeRoot, (store) => store.verifyBlobs(bundle));
});

it("removes unused files and keeps recorded bundles", async () => {
	await withStoreWriter(storeRoot, async (store) => {
		await store.put(
			new TextEncoder().encode("left by an interrupted run"),
			"partial",
			ArtifactKind.STATIC_ASSETS,
		);
		const partial = join(storeRoot, "tmp/interrupted.partial");
		await writeFile(partial, "partial write");
		expect(await store.clean()).toBe(1);
		await expect(readFile(partial)).rejects.toThrow(/ENOENT/u);
		await store.verifyBlobs(bundle);
	});
});

it("refuses a store path that holds no store", async () => {
	const path = join(root, "unmounted");
	for (const open of [withStoreReader, withStoreWriter])
		await expect(open(path, async () => {})).rejects.toThrow(
			/no retained store/u,
		);
	await expect(readdir(path)).rejects.toThrow(/ENOENT/u);
	await rm(join(storeRoot, "journal"), { recursive: true });
	await mkdir(join(storeRoot, "journal"));
	await expect(
		withStoreWriter(storeRoot, (store) => store.clean()),
	).rejects.toThrow(/no retained store/u);
	await expect(createStore(storeRoot)).rejects.toThrow(
		/without their journal/u,
	);
});

it("keeps retained files when the journal records no bundle", async () => {
	const blobs = () => readdir(join(storeRoot, "blobs"), { recursive: true });
	const before = await blobs();
	await rm(join(storeRoot, "journal"), { recursive: true });
	const empty = join(root, "empty");
	await createStore(empty);
	await rename(join(empty, "journal"), join(storeRoot, "journal"));
	await expect(
		withStoreWriter(storeRoot, (store) => store.clean()),
	).rejects.toThrow(/records no bundle/u);
	expect(await blobs()).toEqual(before);
});

it("stops a running command and removes its files when interrupted", async () => {
	const directory = join(storeRoot, "interrupted");
	const script = `
		import { mkdirSync } from "node:fs";
		import { removeWhenInterrupted } from "./src/cleanup.mts";
		import { hostCommands } from "./src/host.mts";
		const directory = process.argv[1];
		mkdirSync(directory, { recursive: true });
		removeWhenInterrupted(directory);
		setTimeout(() => process.kill(process.pid, "SIGHUP"), 200);
		await hostCommands(directory)("tar", "--create", "--file=/dev/null", "--files-from=/dev/zero");
	`;
	const child = spawnSync(
		process.execPath,
		["--input-type=module", "--eval", script, directory],
		{ cwd: join(import.meta.dirname, ".."), timeout: 10_000 },
	);
	expect(child.status).toBe(129);
	await expect(readFile(directory)).rejects.toThrow(/ENOENT/u);
});

it("lets one command change a store at a time", async () => {
	await withStoreWriter(storeRoot, async () => {
		for (const open of [withStoreReader, withStoreWriter])
			await expect(open(storeRoot, async () => {})).rejects.toThrow(
				/Another command/u,
			);
	});
});

it("checks the architecture, Compose version and image store of the host", async () => {
	const host =
		(server: string, compose: string, driver = ""): Run =>
		async (_command, verb) =>
			verb === "version" ? server : verb === "compose" ? compose : driver;
	await expect(
		requireSupportedHost(host("linux/arm64 1.57", "5.8.1")),
	).rejects.toThrow(/arm64 is unavailable/u);
	await expect(
		requireSupportedHost(host("linux/amd64 1.47", "5.8.1")),
	).rejects.toThrow(/Docker Engine 28/u);
	await expect(
		requireSupportedHost(host("linux/amd64 1.57", "1.29.2")),
	).rejects.toThrow(/Compose v2/u);
	await requireSupportedHost(host("linux/amd64 1.48", "v2.40.0"));
	await requireSupportedHost(host("linux/amd64 1.57", "5.8.1"));
	await expect(
		requireDigestPreservingStore(
			host("", "", '[["Backing Filesystem","extfs"]]'),
		),
	).rejects.toThrow(/containerd image store/u);
	await requireDigestPreservingStore(
		host("", "", '[["driver-type","io.containerd.snapshotter.v1"]]'),
	);
});

it("keeps the store on the owner’s hardware unless they choose external storage", async () => {
	const ext4 = 0xef53;
	const nfs = 0x6969;
	const fuse = 0x65735546;
	const overlay = 0x794c7630;
	expect(await storeLocation({ home: root }, async () => ext4)).toBe(
		join(root, "retained/nod"),
	);
	expect(
		await storeLocation({ home: root, store: storeRoot }, async () => ext4),
	).toBe(storeRoot);
	for (const type of [nfs, fuse, overlay, 0]) {
		await expect(
			storeLocation({ store: storeRoot }, async () => type),
		).rejects.toThrow(/--external-store/u);
		expect(
			await storeLocation(
				{ store: storeRoot, external: true },
				async () => type,
			),
		).toBe(storeRoot);
	}
	const remote = join(root, "remote");
	for (const directory of ["tmp", "blobs/sha256", "journal"]) {
		const linked = join(root, "linked", directory);
		await mkdir(remote, { recursive: true });
		await mkdir(dirname(linked), { recursive: true });
		await symlink(remote, linked);
		await expect(
			storeLocation({ store: join(root, "linked") }, async (path) =>
				path.endsWith("remote") ? nfs : ext4,
			),
		).rejects.toThrow(/--external-store/u);
		await rm(join(root, "linked"), { recursive: true });
	}
	for (const store of ["", "relative"])
		await expect(storeLocation({ home: root, store })).rejects.toThrow(
			/absolute path/u,
		);
	await expect(storeLocation({})).rejects.toThrow(/--home/u);
});
