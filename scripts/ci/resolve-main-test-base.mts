import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { asObject, asText, parseJson } from "./runner-routing.mts";

export function commitExists(rev: string): boolean {
	return (
		spawnSync(
			"git",
			["cat-file", "-e", "--end-of-options", `${rev}^{commit}`],
			{ stdio: "ignore" },
		).status === 0
	);
}

export function isAncestor(ancestor: string, commit: string): boolean {
	return (
		spawnSync(
			"git",
			["merge-base", "--is-ancestor", "--end-of-options", ancestor, commit],
			{
				stdio: "ignore",
			},
		).status === 0
	);
}

export type MainTestBaseSource =
	| "last-green"
	| "push-before"
	| "head-parent"
	| "none";

export type ResolvedMainTestBase = Readonly<{
	base: string;
	source: MainTestBaseSource;
}>;

export type WorkflowRunRow = Readonly<{
	head_sha: string;
	conclusion: string | null;
	event: string;
	path: string;
}>;

export type FetchLastGreenOptions = Readonly<{
	repository: string;
	token: string;
	workflowBasename: string;
	head: string;
	fetch: (url: string, init: RequestInit) => Promise<Response>;
}>;

export async function fetchLastGreenMainSha(
	options: FetchLastGreenOptions,
): Promise<string | undefined> {
	const [owner, repo] = options.repository.split("/");
	if (!owner || !repo) return undefined;
	const url = `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(options.workflowBasename)}/runs?branch=main&event=push&status=completed&per_page=30`;
	try {
		const response = await options.fetch(url, {
			signal: AbortSignal.timeout(15_000),
			headers: {
				Accept: "application/vnd.github+json",
				Authorization: `Bearer ${options.token}`,
				"X-GitHub-Api-Version": "2022-11-28",
			},
		});
		if (!response.ok) return undefined;
		const runs = asObject(parseJson(await response.text()))?.workflow_runs;
		for (const value of Array.isArray(runs) ? runs : []) {
			const run = asObject(value);
			if (asText(run?.conclusion) !== "success") continue;
			const path = asText(run?.path);
			const headSha = asText(run?.head_sha);
			if (path === undefined || headSha === undefined) continue;
			if (!path.endsWith(`/${options.workflowBasename}`)) continue;
			const sha = headSha.trim();
			if (!/^[0-9a-f]{40}$/iu.test(sha)) continue;
			if (sha === options.head) continue;
			if (!commitExists(sha)) continue;
			if (!isAncestor(sha, options.head)) continue;
			return sha;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

export function resolveMainTestBase(input: {
	eventName: string;
	pushBefore: string;
	head: string;
	lastGreenSha?: string;
}): ResolvedMainTestBase {
	if (input.eventName === "schedule") {
		return { base: "", source: "none" };
	}
	const head = input.head.trim();
	if (
		input.lastGreenSha &&
		commitExists(input.lastGreenSha) &&
		isAncestor(input.lastGreenSha, head)
	) {
		return { base: input.lastGreenSha, source: "last-green" };
	}
	const before = input.pushBefore.trim();
	if (before && before !== "0".repeat(40) && commitExists(before)) {
		return { base: before, source: "push-before" };
	}
	const parent = spawnSync(
		"git",
		["rev-parse", "--verify", "--end-of-options", `${head}^`],
		{
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		},
	).stdout.trim();
	if (parent && commitExists(parent)) {
		return { base: parent, source: "head-parent" };
	}
	return { base: "", source: "none" };
}

async function main(): Promise<void> {
	const eventName = process.env.EVENT_NAME ?? "";
	const pushBefore = process.env.PUSH_BEFORE ?? "";
	const head = process.env.HEAD_SHA ?? "";
	const repository = process.env.GITHUB_REPOSITORY ?? "";
	const token = process.env.GITHUB_TOKEN?.trim() ?? "";
	let lastGreen: string | undefined;
	if (token && repository && eventName === "push") {
		lastGreen = await fetchLastGreenMainSha({
			repository,
			token,
			workflowBasename: "hobo-ci.yml",
			head,
			fetch: globalThis.fetch,
		});
	}
	const resolved = resolveMainTestBase(
		lastGreen === undefined
			? { eventName, pushBefore, head }
			: { eventName, pushBefore, head, lastGreenSha: lastGreen },
	);
	process.stdout.write(`${resolved.base}\n`);
	process.stderr.write(
		`main test base: ${resolved.source} (${resolved.base || "repo-wide"})\n`,
	);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	void main();
}
