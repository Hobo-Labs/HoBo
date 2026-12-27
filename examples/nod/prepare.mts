import { createHash, randomUUID } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { requireLocalDeploymentOwner } from "@hobo/cli/local-container-maintenance";

import {
	digest,
	ensureAsset,
	present,
	privateDirectory,
	verify,
} from "./src/assets.mts";
import { removeWhenInterrupted } from "./src/cleanup.mts";
import { localCredentials } from "./src/credentials.ts";
import {
	approvedDestination,
	hostCommands,
	readableError,
	requireBuildSpace,
	requireDigestPreservingStore,
	requireImageBuilder,
	requireOutboundAccess,
	requireSupportedHost,
} from "./src/host.mts";
import {
	type ImageIds,
	prepareImages,
	serviceImages,
} from "./src/prepare-images.mts";
import {
	proxySettings,
	useProxy,
	warnWithoutDaemonProxy,
} from "./src/proxy.mts";
import {
	changeAddress,
	dnsRecords,
	originOf,
	saveAddress,
} from "./src/public-address.mts";
import { nodRelease } from "./src/release.ts";
import { storeLocation } from "./src/store-location.mts";
import { requireUpgradedRevision } from "./src/upgraded-revision.mts";

const { model, proxy } = nodRelease;

function megabytes(bytes: number) {
	return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function seconds(elapsedMs: number) {
	return `${(elapsedMs / 1000).toFixed(1)} s`;
}

function outsideProject(projectDir: string, target: string) {
	const delta = relative(projectDir, target);
	return delta === ".." || delta.startsWith("../");
}

async function loadRetention(root: string) {
	const [bundles, stores] = await Promise.all([
		import("./src/retained-bundle.mts"),
		import("./src/retained-store.mts"),
	]);
	return { ...bundles, ...stores, root };
}

async function main() {
	const { values } = parseArgs({
		options: {
			"approve-local": { type: "boolean" },
			home: { type: "string" },
			model: { type: "string" },
			proxy: { type: "string" },
			offline: { type: "boolean", default: false },
			retain: { type: "boolean", default: false },
			store: { type: "string" },
			"external-store": { type: "boolean", default: false },
			bundle: { type: "string" },
			adopt: { type: "string", multiple: true },
			"base-domain": { type: "string" },
			"acme-directory": { type: "string" },
			"acme-root": { type: "string" },
		},
	});
	if (!values["approve-local"] || !values.home || !isAbsolute(values.home))
		throw new Error(
			"Review the local deployment and use --approve-local --home <absolute HoBo home>.",
		);

	const usesStore =
		values.retain || values.store !== undefined || values.bundle !== undefined;
	if (values["external-store"] && !usesStore)
		throw new Error(
			"--external-store applies to a retained bundle. Add --retain, --store or --bundle.",
		);
	if (values.retain && values.bundle !== undefined)
		throw new Error(
			"Use --retain to keep a new bundle or --bundle to restore one.",
		);
	if (values.bundle && (values.offline || values.model || values.proxy))
		throw new Error(
			"--bundle supplies the images, model and proxy. Omit --offline, --model and --proxy.",
		);
	if (usesStore && values.offline)
		throw new Error(
			"Retaining a bundle needs the pinned source. Omit --offline.",
		);

	const retention = usesStore
		? await loadRetention(
				await storeLocation({
					home: values.home,
					store: values.store,
					external: values["external-store"],
				}),
			)
		: undefined;
	const bundle =
		values.bundle === undefined
			? undefined
			: retention?.requireDigest(values.bundle, "bundle");

	const outbound = proxySettings(bundle || values.offline ? {} : process.env);
	if (outbound.proxied) useProxy(outbound.variables);

	const projectDir = await realpath(import.meta.dirname);
	await requireLocalDeploymentOwner(projectDir);
	const composePath = join(projectDir, "local.compose.json");
	const compose = JSON.parse(await readFile(composePath, "utf8"));
	const home = resolve(values.home);
	if (!outsideProject(projectDir, home))
		throw new Error("Choose a HoBo home outside the project.");
	await mkdir(home, { recursive: true, mode: 0o700 });
	if ((await realpath(home)) !== home)
		throw new Error("Use the canonical path to the HoBo home.");
	const approvals = join(home, "local-containers");
	await privateDirectory(approvals);
	const modelPath = values.model
		? await realpath(values.model)
		: join(approvals, model.name);
	if (!outsideProject(projectDir, modelPath) || modelPath.includes("$"))
		throw new Error(
			"Keep the model outside the project, in a path without interpolation.",
		);
	if (retention && !bundle) await retention.createStore(retention.root);
	const assets = join(projectDir, ".assets");
	await privateDirectory(assets);

	const projectId = createHash("sha256").update(projectDir).digest("hex");
	const approvalPath = join(approvals, `${projectId}.json`);
	await requireUpgradedRevision(home, projectId, nodRelease.revision);
	const previous = (await present(approvalPath))
		? JSON.parse(await readFile(approvalPath, "utf8"))
		: undefined;
	const destination = approvedDestination(
		Object.keys(compose.volumes),
		values.adopt,
		previous?.destination?.adoptedVolumes,
	);
	const address = await changeAddress(home, {
		baseDomain: values["base-domain"],
		acmeDirectory: values["acme-directory"],
		acmeRoot: values["acme-root"],
	});
	const publicOrigin = originOf(address);
	const files = [
		"./src/ingress.mts",
		"./src/model-api.mts",
		"./owner.md",
		"./.assets/docker-proxy.mjs",
	];
	const scratch = await mkdtemp(
		retention ? join(approvals, ".nod-bundle-") : join(tmpdir(), "nod-build-"),
	);
	const forgetScratch = removeWhenInterrupted(scratch);
	const temporary = join(approvals, `.${randomUUID()}`);
	try {
		const run = hostCommands(scratch, outbound.variables);
		await requireSupportedHost(run);
		if (retention) await requireDigestPreservingStore(run);
		if (!bundle && !values.offline) {
			await requireImageBuilder(run);
			if (outbound.proxied) await warnWithoutDaemonProxy(run);
			await requireBuildSpace(run, nodRelease);
			const modelReady =
				values.model || (await present(join(approvals, model.name)));
			const proxyReady =
				values.proxy || (await present(join(assets, proxy.name)));
			await requireOutboundAccess([
				nodRelease.repository,
				...(proxyReady ? [] : [proxy.url]),
				...(modelReady ? [] : [model.url]),
			]);
		}
		let images: ImageIds;
		if (retention && bundle) {
			const store = await retention.openRetainedStore(
				retention.root,
				join(scratch, "journal"),
			);
			try {
				const restored = await retention.restoreBundle(
					run,
					store,
					scratch,
					nodRelease,
					bundle,
					{ proxy: assets, model: approvals },
				);
				images = restored.images;
				console.log(
					`Restored ${bundle}: ${megabytes(restored.bytes)} read in ${seconds(restored.elapsedMs)}, ${restored.loaded} images loaded, ${restored.reused} already present.`,
				);
			} finally {
				store.close();
			}
		} else {
			const startedAt = Date.now();
			if (values.model) await verify(modelPath, model);
			else await ensureAsset(model, approvals, values.offline);
			const proxyPath = await ensureAsset(
				proxy,
				assets,
				values.offline,
				values.proxy,
			);
			images = await prepareImages(
				run,
				scratch,
				nodRelease,
				values.offline,
				outbound.buildOptions,
			);
			if (retention) {
				const acquiredMs = Date.now() - startedAt;
				const retained = await retention.withStoreWriter(
					retention.root,
					(store) =>
						retention.retainBundle(
							run,
							store,
							scratch,
							nodRelease,
							images,
							{ proxy: proxyPath, model: modelPath },
							startedAt,
						),
				);
				console.log(
					`Retained ${retained.bundle}: ${megabytes(retained.bytes)}, acquired from upstream in ${seconds(acquiredMs)}. Keep this identity with your backups.`,
				);
			}
		}
		const approval = {
			schemaVersion: "hobo.local-containers/v1",
			projectDir,
			composeSha256: await digest(composePath),
			images: serviceImages(images),
			files: Object.fromEntries(
				await Promise.all(
					files.map(async (path) => [
						path,
						await digest(join(projectDir, path)),
					]),
				),
			),
			assets: { MODEL_PATH: { path: modelPath, sha256: model.sha256 } },
			socketService: "runtime",
			...localCredentials,
			destination,
			...(publicOrigin !== undefined && { publicOrigin }),
		};
		await writeFile(temporary, JSON.stringify(approval), {
			flag: "wx",
			mode: 0o600,
		});
		await rename(temporary, approvalPath);
		if (address) await saveAddress(home, address);
	} finally {
		await rm(temporary, { force: true });
		await rm(scratch, { recursive: true, force: true });
		forgetScratch();
	}
	console.log("Local assets verified.");
	if (address && publicOrigin) {
		console.log(`Public address: ${publicOrigin}`);
		console.log("It is not ready until these DNS records exist:");
		for (const record of dnsRecords(address)) console.log(`  ${record}`);
		console.log(
			"If Nod is running, run hobo down first. After hobo up, run node src/public-proxy.mts start with the same --home.",
		);
	}
	if (!process.connected) console.log("Use hobo up to deploy.");
	console.log(
		`Owner sign-in entry: HOBO_${projectId.slice(0, 16).toUpperCase()}_${localCredentials.accessSecret}`,
	);
}

try {
	await main();
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	if (error instanceof Error && error.cause instanceof Error)
		console.error(readableError(error.cause.message));
	process.exitCode = 1;
}
