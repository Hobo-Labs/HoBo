import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { inspectImage, type Run } from "./host.mts";
import type { ImageName, Release } from "./release.ts";

const dockerfiles = {
	server: "deployment/self-host/Dockerfile",
	workspace: "Dockerfile.workspace",
	browser: "Dockerfile.browser",
} as const;

export type ImageIds = Readonly<Record<ImageName, string>>;

export const sourceArchive = "nod.tar";
export const sourceDirectory = "src";

export async function prepareImages(
	run: Run,
	scratch: string,
	release: Release,
	offline: boolean,
	buildOptions: readonly string[] = [],
): Promise<ImageIds> {
	const { images, revision } = release;

	async function dependency(image: string) {
		try {
			return await inspectImage(run, image);
		} catch {
			if (offline)
				throw new Error(`Missing verified local dependency ${image}.`);
			await run(
				"docker",
				"pull",
				"--quiet",
				"--platform",
				"linux/amd64",
				image,
			);
			return await inspectImage(run, image);
		}
	}
	const node = await dependency(images.node);
	const postgres = await dependency(images.postgres);
	const inference = await dependency(images.inference);

	const source = join(scratch, sourceDirectory);
	if (!offline) {
		console.log("Preparing the pinned Nod source and images.");
		await run("git", "init", "--quiet");
		await run(
			"git",
			"fetch",
			"--quiet",
			"--depth=1",
			"--no-tags",
			release.repository,
			revision,
		);
		if (
			(await run("git", "rev-parse", "FETCH_HEAD")) !== revision ||
			(await run("git", "rev-parse", "FETCH_HEAD^{tree}")) !== release.tree
		)
			throw new Error(
				"Nod source identity does not match the approved release.",
			);
		await mkdir(source);
		await run(
			"git",
			"archive",
			"--format=tar",
			`--output=${sourceArchive}`,
			revision,
		);
		await run(
			"tar",
			"--extract",
			"--file",
			sourceArchive,
			"--no-same-owner",
			"--directory",
			source,
		);
	}

	async function application(service: keyof typeof dockerfiles) {
		const image = images[service];
		if (!offline) {
			const receipt = join(scratch, `${service}.id`);
			await run(
				"docker",
				"build",
				"--progress=plain",
				"--iidfile",
				receipt,
				...buildOptions,
				"--platform",
				"linux/amd64",
				"--file",
				join(source, dockerfiles[service]),
				"--label",
				`org.opencontainers.image.revision=${revision}`,
				"--tag",
				image,
				source,
			);
			const id = (await readFile(receipt, "utf8")).trim();
			if ((await inspectImage(run, image, revision)) !== id)
				throw new Error(`Unexpected build receipt for ${image}.`);
			return id;
		}
		return await inspectImage(run, image, revision);
	}
	return {
		server: await application("server"),
		browser: await application("browser"),
		workspace: await application("workspace"),
		node,
		postgres,
		inference,
	};
}

export function serviceImages(ids: ImageIds) {
	const { node, ...services } = ids;
	return { ...services, runtime: node, ingress: node, "model-api": node };
}
