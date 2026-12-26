#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SDK_PACKAGES } from "./sdk-package-list.mts";
import {
	deployPackage,
	RELEASE_OCI_STAGE_SPECS,
	RELEASE_SERVICE_STAGE_SPECS,
	stageReleaseOciApp,
} from "./stage-release-oci-app.mts";

const root = join(import.meta.dirname, "..", "..");

export function stagingOrder(ids: readonly string[]): string[] {
	const needsSdk = ids.includes("hobo-cli") || ids.includes("hobo-sdk");
	return [
		...(needsSdk ? ["hobo-sdk"] : []),
		...ids.filter((id) => id !== "hobo-sdk"),
	];
}

export function stagingBuildTargets(ids: readonly string[]): string[] {
	const targets = ids.flatMap((id): readonly string[] => {
		if (id === "hobo-sdk") return SDK_PACKAGES;
		const spec = Object.entries({
			...RELEASE_OCI_STAGE_SPECS,
			...RELEASE_SERVICE_STAGE_SPECS,
		}).find(([key]) => key === id)?.[1];
		if (!spec) throw new Error(`release image ${id} has nothing to stage`);
		if (spec.kind === "deploy") return [spec.packageName];
		return spec.kind === "site" ? ["@hobo/site"] : [];
	});
	return [...new Set(targets)];
}

function build(targets: readonly string[]): void {
	if (targets.length === 0) return;
	const result = spawnSync(
		process.execPath,
		[
			"--no-warnings",
			"scripts/dev/build-workspace.mts",
			"--verify-generated",
			...targets.flatMap((name) => ["--filter", name]),
		],
		{ cwd: root, stdio: "inherit" },
	);
	if (result.status !== 0)
		throw new Error(`the release packages did not build (${result.status})`);
}

function stage(id: string, directory: string): void {
	const service = Object.entries(RELEASE_SERVICE_STAGE_SPECS).find(
		([key]) => key === id,
	)?.[1];
	if (service) {
		deployPackage(root, directory, service, true);
		return;
	}
	if (id === "hobo-cli") {
		stageReleaseOciApp(id, directory, {
			skipBuild: true,
			sdkArtifactsDir: join(directory, "../hobo-sdk/artifacts"),
		});
		return;
	}
	stageReleaseOciApp(id, directory, { skipBuild: true });
}

function main(): void {
	const ids = stagingOrder(process.argv.slice(2));
	if (ids.length === 0) {
		console.error("usage: stage-affected-release-images.mts <image-id>...");
		process.exit(2);
	}
	build(stagingBuildTargets(ids));
	const directory = mkdtempSync(
		join(process.env.LANE_TMP ?? tmpdir(), "hobo-release-staging-"),
	);
	try {
		for (const id of ids) {
			const started = performance.now();
			console.log(`::group::stage ${id}`);
			stage(id, join(directory, id));
			console.log("::endgroup::");
			console.log(
				`${id} staged in ${Math.round((performance.now() - started) / 1000)}s`,
			);
			if (id !== "hobo-sdk")
				rmSync(join(directory, id), { recursive: true, force: true });
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

if (import.meta.url === `file://${process.argv[1]}`) main();
