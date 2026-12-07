import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const RELEASE_RUNTIME_REPOSITORY = "hobo-runtime";
export const RELEASE_RUNTIME_LOCAL_TAG = `${RELEASE_RUNTIME_REPOSITORY}:local`;
export const RELEASE_RUNTIME_DIR = join(
	"deploy",
	"release",
	"images",
	RELEASE_RUNTIME_REPOSITORY,
);

export type ReleaseRuntimeInputs = Readonly<{
	dockerfile: string;
	etcFiles: Readonly<Record<string, string>>;
	nodeVersion: string;
	arch: string;
}>;

export function releaseRuntimeImageTag(inputs: ReleaseRuntimeInputs): string {
	const hash = createHash("sha256");
	hash.update(inputs.dockerfile);
	for (const name of Object.keys(inputs.etcFiles).sort())
		hash.update(`\0${name}\0${inputs.etcFiles[name]}`);
	hash.update(`\0${inputs.nodeVersion}\0${inputs.arch}`);
	return `${RELEASE_RUNTIME_REPOSITORY}:${hash.digest("hex").slice(0, 16)}`;
}

function runtimeInputs(root: string): ReleaseRuntimeInputs {
	const dir = join(root, RELEASE_RUNTIME_DIR);
	const etcFiles = Object.fromEntries(
		readdirSync(join(dir, "etc")).map((name) => [
			name,
			readFileSync(join(dir, "etc", name), "utf8"),
		]),
	);
	return {
		dockerfile: readFileSync(join(dir, "Dockerfile"), "utf8"),
		etcFiles,
		nodeVersion: process.version,
		arch: process.arch,
	};
}

function docker(args: readonly string[]): number | null {
	return spawnSync("docker", args, { stdio: ["ignore", "ignore", "inherit"] })
		.status;
}

export function ensureReleaseRuntimeImage(root: string): string {
	const tag = releaseRuntimeImageTag(runtimeInputs(root));
	if (docker(["image", "inspect", tag]) === 0) return tag;
	const context = mkdtempSync(join(tmpdir(), "hobo-runtime-"));
	try {
		cpSync(join(root, RELEASE_RUNTIME_DIR, "etc"), join(context, "etc"), {
			recursive: true,
		});
		cpSync(realpathSync(process.execPath), join(context, "node"));
		const status = spawnSync(
			"docker",
			[
				"build",
				"-f",
				join(root, RELEASE_RUNTIME_DIR, "Dockerfile"),
				"-t",
				tag,
				"-t",
				RELEASE_RUNTIME_LOCAL_TAG,
				context,
			],
			{ stdio: "inherit" },
		).status;
		if (status !== 0)
			throw new Error(`docker build of ${tag} failed (${status})`);
	} finally {
		rmSync(context, { recursive: true, force: true });
	}
	return tag;
}

if (process.argv[1] === import.meta.filename)
	process.stdout.write(
		`${ensureReleaseRuntimeImage(join(import.meta.dirname, "..", ".."))}\n`,
	);
