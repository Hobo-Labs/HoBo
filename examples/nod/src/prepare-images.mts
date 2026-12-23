import { mkdir } from "node:fs/promises";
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
): Promise<ImageIds> {
	const { images, revision } = release;

	function dependency(image: string) {
		try {
			return inspectImage(run, image);
		} catch {
			if (offline)
				throw new Error(`Missing verified local dependency ${image}.`);
			run("docker", "pull", "--quiet", "--platform", "linux/amd64", image);
			return inspectImage(run, image);
		}
	}
	const node = dependency(images.node);
	const postgres = dependency(images.postgres);
	const inference = dependency(images.inference);

	const source = join(scratch, sourceDirectory);
	if (!offline) {
		console.log("Preparing the pinned Nod source and images.");
		run("git", "init", "--quiet");
		run(
			"git",
			"fetch",
			"--quiet",
			"--depth=1",
			"--no-tags",
			release.repository,
			revision,
		);
		if (
			run("git", "rev-parse", "FETCH_HEAD") !== revision ||
			run("git", "rev-parse", "FETCH_HEAD^{tree}") !== release.tree
		)
			throw new Error(
				"Nod source identity does not match the approved release.",
			);
		await mkdir(source);
		run(
			"git",
			"archive",
			"--format=tar",
			`--output=${sourceArchive}`,
			revision,
		);
		run(
			"tar",
			"--extract",
			"--file",
			sourceArchive,
			"--no-same-owner",
			"--directory",
			source,
		);
	}

	function application(service: keyof typeof dockerfiles) {
		const image = images[service];
		if (!offline) {
			const id = run(
				"docker",
				"build",
				"--quiet",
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
			if (inspectImage(run, image, revision) !== id)
				throw new Error(`Unexpected build receipt for ${image}.`);
			return id;
		}
		return inspectImage(run, image, revision);
	}
	return {
		server: application("server"),
		browser: application("browser"),
		workspace: application("workspace"),
		node,
		postgres,
		inference,
	};
}

export function serviceImages(ids: ImageIds) {
	const { node, ...services } = ids;
	return { ...services, runtime: node, ingress: node, "model-api": node };
}
