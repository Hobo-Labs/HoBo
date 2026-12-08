import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import type { Bucket, LaneResult } from "./ci-lanes.mts";

export type BucketLaneResult = Pick<LaneResult, "id" | "status">;

export type LaneRecovery<B extends Pick<Bucket, "name">> = Readonly<{
	retry: readonly B[];
	failed: readonly string[];
	recoverable: boolean;
}>;

export function planLaneRecovery<B extends Pick<Bucket, "name">>(
	buckets: readonly B[],
	results: ReadonlyMap<string, readonly BucketLaneResult[]>,
): LaneRecovery<B> {
	const retry: B[] = [];
	const failed: string[] = [];
	for (const bucket of buckets) {
		const lanes = results.get(bucket.name);
		if (lanes === undefined) retry.push(bucket);
		else if (lanes.some((lane) => lane.status === "failed"))
			failed.push(bucket.name);
	}
	return {
		retry,
		failed,
		recoverable: failed.length === 0 && retry.length > 0,
	};
}

type Artifact = Readonly<{
	id: number;
	name: string;
	expired: boolean;
	created_at: string;
}>;

async function api(path: string, token: string): Promise<Response> {
	const base = process.env.GITHUB_API_URL ?? "https://api.github.com";
	const response = await fetch(`${base}${path}`, {
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/vnd.github+json",
		},
	});
	if (!response.ok) throw new Error(`GET ${path} answered ${response.status}`);
	return response;
}

async function laneArtifacts(
	repo: string,
	runId: string,
	token: string,
): Promise<Map<string, Artifact>> {
	const latest = new Map<string, Artifact>();
	for (let page = 1; ; page++) {
		const body = (await (
			await api(
				`/repos/${repo}/actions/runs/${runId}/artifacts?per_page=100&page=${page}`,
				token,
			)
		).json()) as { artifacts: Artifact[] };
		for (const artifact of body.artifacts) {
			if (artifact.expired || !artifact.name.startsWith("lanes-")) continue;
			const seen = latest.get(artifact.name);
			if (!seen || seen.created_at < artifact.created_at)
				latest.set(artifact.name, artifact);
		}
		if (body.artifacts.length < 100) return latest;
	}
}

async function artifactResults(
	repo: string,
	artifact: Artifact,
	token: string,
): Promise<BucketLaneResult[]> {
	const zip = join(mkdtempSync(join(tmpdir(), "lanes-recover-")), "a.zip");
	const response = await api(
		`/repos/${repo}/actions/artifacts/${artifact.id}/zip`,
		token,
	);
	writeFileSync(zip, Buffer.from(await response.arrayBuffer()));
	const listed = spawnSync("unzip", ["-Z1", zip], { encoding: "utf8" });
	const files = (listed.stdout ?? "")
		.split("\n")
		.filter((file) => /^results-[^/]+\.json$/.test(file));
	const lanes: BucketLaneResult[] = [];
	for (const file of files) {
		const read = spawnSync("unzip", ["-p", zip, file], { encoding: "utf8" });
		if (read.status !== 0) throw new Error(`unzip ${file} failed`);
		lanes.push(...(JSON.parse(read.stdout) as BucketLaneResult[]));
	}
	return files.length > 0 ? lanes : [{ id: artifact.name, status: "failed" }];
}

async function main(): Promise<void> {
	const repo = process.env.GITHUB_REPOSITORY ?? "";
	const runId = process.env.GITHUB_RUN_ID ?? "";
	const token = process.env.GITHUB_TOKEN ?? "";
	const buckets = JSON.parse(process.env.LANES_BUCKETS ?? "[]") as Bucket[];
	const artifacts = await laneArtifacts(repo, runId, token);
	const results = new Map<string, readonly BucketLaneResult[]>();
	for (const bucket of buckets) {
		const artifact = artifacts.get(`lanes-${bucket.name}`);
		if (artifact)
			results.set(bucket.name, await artifactResults(repo, artifact, token));
	}
	const plan = planLaneRecovery(buckets, results);
	const output = process.env.GITHUB_OUTPUT;
	const lines = [
		`retry-buckets=${JSON.stringify(plan.retry)}`,
		`retry-any=${plan.retry.length > 0}`,
		`recoverable=${plan.recoverable}`,
	];
	if (output) appendFileSync(output, `${lines.join("\n")}\n`);
	process.stderr.write(
		`lane buckets without results: ${plan.retry.map((b) => b.name).join(", ") || "none"}; failed: ${plan.failed.join(", ") || "none"}\n`,
	);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	try {
		await main();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`::error::${message}`);
		process.exitCode = 1;
	}
}
