import { createHash } from "node:crypto";
import {
	chmod,
	mkdir,
	open,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	ArtifactKind,
	type ArtifactRef,
	ArtifactRefSchema,
	BUILD_MANIFEST_SCHEMA,
	type BuildManifestRecord,
	BuildManifestRecordSchema,
	type Digest,
	ProvenanceRefSchema,
	SourceRefSchema,
} from "@hobo/cd-core";
import {
	isJsonArray,
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJsonText,
	stringAt,
} from "@hobo/cd-core/artifacts";
import { writeBuildManifest } from "@hobo/cd-core/builds";

import { ensureAsset, verify } from "./assets.mts";
import { inspectImage, type Run } from "./host.mts";
import {
	type ImageIds,
	sourceArchive,
	sourceDirectory,
} from "./prepare-images.mts";
import { type ImageName, imageNames, type Release } from "./release.ts";
import { type RetainedStore, requireDigest } from "./retained-store.mts";

const platform = "linux/amd64";
const statementName = "provenance.json";
const statementType = "https://in-toto.io/Statement/v1";
const predicateType = "https://slsa.dev/provenance/v1";
const builder = "https://github.com/Hobo-Labs/HoBo/examples/nod";
const notices = ["LICENSE", "NOTICE"] as const;
const builtImages: readonly ImageName[] = ["server", "browser", "workspace"];

export type Acquisition = Readonly<{
	bundle: Digest;
	images: ImageIds;
	elapsedMs: number;
	bytes: number;
	loaded: number;
	reused: number;
}>;

const archiveOf = (name: ImageName) => `${name}.tar`;

function declarationHash({ revision, tree, images, proxy, model }: Release) {
	const pins = JSON.stringify([
		revision,
		tree,
		imageNames.map((name) => [name, images[name]]),
		proxy.sha256,
		model.sha256,
	]);
	return `sha256:${createHash("sha256").update(pins).digest("hex")}`;
}

function restorableTag(release: Release, name: ImageName) {
	const [reference = ""] = release.images[name].split("@");
	if (reference === release.images[name]) return reference;
	const repository = reference.replace(/:[^:/]*$/u, "");
	return `${repository}:nod-${release.revision}`;
}

function entries(value: JsonValue | undefined) {
	return isJsonArray(value) ? value.filter((item) => isJsonObject(item)) : [];
}

function member(object: JsonObject | undefined, key: string) {
	const value = object && Object.hasOwn(object, key) ? object[key] : undefined;
	return isJsonObject(value) ? value : undefined;
}

async function readArchive(run: Run, archive: string, directory: string) {
	async function extract(...paths: string[]) {
		await run(
			"tar",
			"--extract",
			"--file",
			archive,
			"--directory",
			directory,
			...paths,
		);
		return Promise.all(
			paths.map(async (path) =>
				parseJsonText(await readFile(join(directory, path), "utf8")),
			),
		);
	}
	await mkdir(directory);
	const [index, contents] = await extract("index.json", "manifest.json");
	const [image, ...others] = entries(
		isJsonObject(index) ? index.manifests : undefined,
	);
	const configPath = stringAt(entries(contents)[0] ?? {}, "Config") ?? "";
	if (
		!image ||
		others.length ||
		!/^blobs\/sha256\/[a-f0-9]{64}$/u.test(configPath)
	)
		throw new Error("The image archive does not describe exactly one image.");
	const [config] = await extract(configPath);
	if (!isJsonObject(config))
		throw new Error("The image archive has no readable configuration.");
	return {
		id: stringAt(image, "digest"),
		platform: `${stringAt(config, "os")}/${stringAt(config, "architecture")}`,
		revision: stringAt(
			member(member(config, "config"), "Labels") ?? {},
			"org.opencontainers.image.revision",
		),
	};
}

async function checkArchive(
	run: Run,
	release: Release,
	name: ImageName,
	id: string,
	archive: string,
	directory: string,
) {
	const found = await readArchive(run, archive, directory);
	if (found.platform !== platform)
		throw new Error(
			`The retained ${name} image is for ${found.platform}. Nod needs ${platform}.`,
		);
	if (
		found.id !== id ||
		(builtImages.includes(name) && found.revision !== release.revision)
	)
		throw new Error(
			`The retained ${name} image does not match its recorded identity.`,
		);
}

async function putFile(
	store: RetainedStore,
	name: string,
	kind: ArtifactKind,
	path: string,
	partBytes: number,
) {
	const parts: ArtifactRef[] = [];
	const file = await open(path);
	try {
		const { size } = await file.stat();
		for (let offset = 0; offset < size; offset += partBytes) {
			const part = Buffer.alloc(Math.min(partBytes, size - offset));
			let filled = 0;
			while (filled < part.length) {
				const { bytesRead } = await file.read(
					part,
					filled,
					part.length - filled,
					offset + filled,
				);
				if (!bytesRead) throw new Error(`${name} changed while it was read.`);
				filled += bytesRead;
			}
			const index = String(parts.length).padStart(4, "0");
			parts.push(await store.put(part, `${name}/${index}`, kind));
		}
	} finally {
		await file.close();
	}
	if (!parts.length) throw new Error(`${name} is empty.`);
	return parts;
}

function provenance(
	release: Release,
	images: ImageIds,
	startedOn: string,
	finishedOn: string,
) {
	return JSON.stringify({
		_type: statementType,
		subject: imageNames.map((name) => ({
			name: release.images[name],
			digest: { sha256: images[name].replace("sha256:", "") },
		})),
		predicateType,
		predicate: {
			buildDefinition: {
				buildType: `${builder}/prepare-images`,
				externalParameters: { platform },
				resolvedDependencies: [
					{
						uri: `git+${release.repository}@${release.revision}`,
						digest: { gitCommit: release.revision, gitTree: release.tree },
					},
				],
			},
			runDetails: {
				builder: { id: builder },
				metadata: { startedOn, finishedOn },
			},
		},
	});
}

export async function retainBundle(
	...request: Parameters<typeof collectBundle>
) {
	const [, store] = request;
	try {
		return await collectBundle(...request);
	} catch (error) {
		await store.discardAdded().catch(() => undefined);
		throw error;
	}
}

async function collectBundle(
	run: Run,
	store: RetainedStore,
	scratch: string,
	release: Release,
	images: ImageIds,
	paths: Readonly<{ proxy: string; model: string }>,
	startedAt: number,
	partBytes = 256 * 1024 * 1024,
) {
	const artifacts: ArtifactRef[] = [];
	const keep = async (name: string, kind: ArtifactKind, path: string) =>
		artifacts.push(...(await putFile(store, name, kind, path, partBytes)));

	await verify(paths.proxy, release.proxy);
	await verify(paths.model, release.model);
	await keep(
		sourceArchive,
		ArtifactKind.SOURCE_TREE,
		join(scratch, sourceArchive),
	);
	for (const notice of notices)
		await keep(
			notice,
			ArtifactKind.STATIC_ASSETS,
			join(scratch, sourceDirectory, notice),
		);
	await keep(release.proxy.name, ArtifactKind.STATIC_ASSETS, paths.proxy);
	await keep(release.model.name, ArtifactKind.STATIC_ASSETS, paths.model);

	for (const name of imageNames) {
		const archive = join(scratch, archiveOf(name));
		const tag = restorableTag(release, name);
		if (tag !== release.images[name])
			await run("docker", "tag", release.images[name], tag);
		await run("docker", "save", "--output", archive, tag);
		await checkArchive(
			run,
			release,
			name,
			images[name],
			archive,
			join(scratch, `${name}-metadata`),
		);
		await keep(archiveOf(name), ArtifactKind.OCI_IMAGE, archive);
		await rm(archive);
		artifacts.push(
			create(ArtifactRefSchema, {
				name: `image/${name}`,
				kind: ArtifactKind.OCI_IMAGE,
				digest: images[name],
				coordinate: release.images[name],
				ecosystem: "oci",
			}),
		);
	}

	const statement = join(scratch, statementName);
	await writeFile(
		statement,
		provenance(
			release,
			images,
			new Date(startedAt).toISOString(),
			new Date().toISOString(),
		),
	);
	const [evidence] = await putFile(
		store,
		statementName,
		ArtifactKind.STATIC_ASSETS,
		statement,
		partBytes,
	);
	if (!evidence) throw new Error("The provenance statement is empty.");
	artifacts.push(evidence);
	const manifest = writeBuildManifest(
		create(BuildManifestRecordSchema, {
			schemaVersion: BUILD_MANIFEST_SCHEMA,
			bindle: "nod",
			declarationHash: declarationHash(release),
			artifacts,
			source: create(SourceRefSchema, {
				repository: release.repository,
				commit: release.revision,
				builderId: builder,
			}),
			provenance: [
				create(ProvenanceRefSchema, {
					statementDigest: evidence.digest,
					predicateType,
					builderId: builder,
					subjectDigests: imageNames.map((name) => images[name]),
				}),
			],
			labels: { platform, "source-tree": release.tree },
		}),
	);
	const { digest } = await store.put(
		manifest,
		"manifest.json",
		ArtifactKind.STATIC_ASSETS,
	);
	const bundle = requireDigest(digest, "bundle");
	await store.retained(bundle);
	const bytes = artifacts.reduce(
		(sum, item) => sum + Number(item.sizeBytes),
		0,
	);
	return { bundle, bytes: bytes + manifest.byteLength };
}

function parseBundle(manifest: BuildManifestRecord, release: Release) {
	const retainedPlatform = manifest.labels.platform;
	if (retainedPlatform === "linux/arm64")
		throw new Error(
			"This bundle is for Linux arm64, which is unavailable until independently verified.",
		);
	if (retainedPlatform !== platform)
		throw new Error(`This bundle does not support ${platform}.`);
	if (
		manifest.bindle !== "nod" ||
		manifest.source?.commit !== release.revision ||
		manifest.labels["source-tree"] !== release.tree ||
		manifest.declarationHash !== declarationHash(release)
	)
		throw new Error("This bundle was retained for a different Nod release.");

	const parts = new Map<string, Digest[]>();
	const recorded = new Map<string, ArtifactRef>();
	for (const artifact of manifest.artifacts) {
		if (artifact.ecosystem !== "store") {
			recorded.set(artifact.name, artifact);
			continue;
		}
		const [name = "", index] = artifact.name.split("/");
		const known = parts.get(name) ?? [];
		if (Number(index) !== known.length)
			throw new Error(`The bundle does not list every part of ${name}.`);
		known.push(requireDigest(artifact.digest, "recorded artifact"));
		parts.set(name, known);
	}
	function filed(name: string) {
		const digests = parts.get(name);
		if (!digests) throw new Error(`The bundle does not include ${name}.`);
		return digests;
	}
	function image(name: ImageName) {
		const reference = release.images[name];
		const artifact = recorded.get(`image/${name}`);
		const pinned = reference.split("@")[1];
		if (
			!artifact ||
			artifact.coordinate !== reference ||
			(pinned && artifact.digest !== pinned)
		)
			throw new Error(`The bundle does not record the approved ${name} image.`);
		return requireDigest(artifact.digest, `${name} image`);
	}
	const images: ImageIds = {
		server: image("server"),
		browser: image("browser"),
		workspace: image("workspace"),
		node: image("node"),
		postgres: image("postgres"),
		inference: image("inference"),
	};
	return { images, filed, provenance: manifest.provenance };
}

function checkEvidence(
	statement: Uint8Array,
	release: Release,
	images: ImageIds,
) {
	const parsed = parseJsonText(new TextDecoder().decode(statement));
	const document = isJsonObject(parsed) ? parsed : {};
	const definition = member(member(document, "predicate"), "buildDefinition");
	const subjects = new Set(
		entries(document.subject).map(
			(subject) =>
				`sha256:${stringAt(member(subject, "digest") ?? {}, "sha256")}`,
		),
	);
	const fromSource = entries(definition?.resolvedDependencies).some(
		(dependency) => {
			const digest = member(dependency, "digest") ?? {};
			return (
				stringAt(digest, "gitCommit") === release.revision &&
				stringAt(digest, "gitTree") === release.tree
			);
		},
	);
	if (
		stringAt(document, "_type") !== statementType ||
		stringAt(document, "predicateType") !== predicateType ||
		!fromSource ||
		imageNames.some((name) => !subjects.has(images[name]))
	)
		throw new Error("The bundle provenance does not cover this Nod release.");
}

export async function restoreBundle(
	run: Run,
	store: RetainedStore,
	staging: string,
	release: Release,
	bundle: Digest,
	directories: Readonly<{ proxy: string; model: string }>,
): Promise<Acquisition> {
	const startedAt = performance.now();
	let bytes = 0;
	const read = async (digest: Digest, name: string) => {
		const content = await store.read(digest, name);
		bytes += content.byteLength;
		return content;
	};
	const stage = async (name: string, digests: readonly Digest[]) => {
		const path = join(staging, name);
		const file = await open(path, "wx", 0o644);
		try {
			for (const digest of digests)
				await file.writeFile(await read(digest, name));
		} finally {
			await file.close();
		}
		await chmod(path, 0o644);
		return path;
	};

	const { images, filed, provenance } = parseBundle(
		await store.manifest(bundle),
		release,
	);
	const [evidence] = provenance;
	if (
		!evidence ||
		evidence.predicateType !== predicateType ||
		imageNames.some((name) => !evidence.subjectDigests.includes(images[name]))
	)
		throw new Error("The bundle has no provenance for its images.");
	checkEvidence(
		await read(
			requireDigest(evidence.statementDigest, "provenance statement"),
			statementName,
		),
		release,
		images,
	);
	for (const name of [sourceArchive, ...notices])
		for (const digest of filed(name)) await read(digest, name);

	const assets = [
		{ asset: release.proxy, directory: directories.proxy },
		{ asset: release.model, directory: directories.model },
	];
	const staged = new Map<string, string>();
	for (const { asset, directory } of assets) {
		const digests = filed(asset.name);
		const target = join(directory, asset.name);
		if (await stat(target).catch(() => undefined)) {
			await verify(target, asset);
			continue;
		}
		const path = await stage(asset.name, digests);
		await verify(path, asset);
		staged.set(asset.name, path);
	}

	const revisionOf = (name: ImageName) =>
		builtImages.includes(name) ? release.revision : undefined;
	const archives = new Map<ImageName, string>();
	for (const name of imageNames) {
		const digests = filed(archiveOf(name));
		try {
			if (
				(await inspectImage(run, release.images[name], revisionOf(name))) ===
				images[name]
			)
				continue;
		} catch {}
		const archive = await stage(archiveOf(name), digests);
		await checkArchive(
			run,
			release,
			name,
			images[name],
			archive,
			join(staging, `${name}-metadata`),
		);
		archives.set(name, archive);
	}

	for (const { asset, directory } of assets)
		await ensureAsset(asset, directory, true, staged.get(asset.name));
	for (const [name, archive] of archives) {
		await run("docker", "load", "--quiet", "--input", archive);
		if (
			(await inspectImage(run, release.images[name], revisionOf(name))) !==
			images[name]
		)
			throw new Error(`Docker loaded an unexpected ${name} image.`);
	}
	return {
		bundle,
		images,
		elapsedMs: Math.round(performance.now() - startedAt),
		bytes,
		loaded: archives.size,
		reused: imageNames.length - archives.size,
	};
}
