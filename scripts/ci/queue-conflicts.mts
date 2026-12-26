import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asList, asObject, asText, type Http } from "./ci-health.mts";

export type MergeInputs = Readonly<{
	base: string;
	main: string;
	head: string;
}>;

export type EntryMerge = Readonly<{ number: number }> &
	(
		| Readonly<{ state: "merges" }>
		| Readonly<{
				state: "conflicts";
				files: readonly string[];
				ahead: number | null;
		  }>
		| Readonly<{ state: "unread"; reason: string }>
	);

export type QueuedBranch = Readonly<{ number: number; branch: string }>;

export type StuckEntry = Readonly<{
	number: number;
	ahead: readonly QueuedBranch[];
}>;

export type ConflictingFiles = (inputs: MergeInputs) => readonly string[];

const SHA = /^[0-9a-f]{40}$/u;
const GIT_TIMEOUT_MS = 120_000;
const COMMENT_MARKER = "<!-- ci-health:queue-conflict -->";
const NAMED_FILES = 20;
export const MAX_MERGES_WITH_ENTRIES_AHEAD = 20;

export function fileList(files: readonly string[]): string {
	const named = files
		.slice(0, NAMED_FILES)
		.map((file) => `\`${file.replace(/[`\p{Cc}]/gu, "?")}\``)
		.join(", ");
	const more = files.length - NAMED_FILES;
	return more > 0 ? `${named} and ${more} more` : named;
}

export function conflictAdvice(number: number, ahead: number | null): string {
	return `take #${number} out of the merge queue ("Remove from queue" on the pull request), ${ahead === null ? "" : `wait until #${ahead} lands, `}merge main into its branch, push, and once the new CI run passes queue it again with \`pnpm run stack:land -- --apply --pr=${number}\``;
}

function credentials(token: string, remote: string): NodeJS.ProcessEnv {
	if (!token) return {};
	const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
	return {
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: `http.${new URL(remote).origin}/.extraheader`,
		GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
	};
}

export function gitConflicts(remote: string, token: string): ConflictingFiles {
	return ({ base, main, head }) => {
		const directory = mkdtempSync(join(tmpdir(), "hobo-queue-conflicts-"));
		const git = (...args: readonly string[]) =>
			spawnSync("git", [`--git-dir=${directory}`, ...args], {
				encoding: "utf8",
				timeout: GIT_TIMEOUT_MS,
				maxBuffer: 16 * 1024 * 1024,
				env: {
					...process.env,
					...credentials(token, remote),
					GIT_TERMINAL_PROMPT: "0",
				},
			});
		const run = (...args: readonly string[]) => {
			const { status, stderr } = git(...args);
			if (status !== 0)
				throw new Error(`git ${args[0]} failed: ${stderr.trim()}`);
		};
		try {
			run("init", "--quiet", "--bare");
			run("remote", "add", "origin", remote);
			run(
				"fetch",
				"--quiet",
				"--no-tags",
				"--depth=1",
				"--filter=blob:none",
				"origin",
				base,
				main,
				head,
			);
			const { status, stdout, stderr } = git(
				"merge-tree",
				"--write-tree",
				"--name-only",
				"--no-messages",
				"-z",
				`--merge-base=${base}`,
				main,
				head,
			);
			if (status === 0) return [];
			const files = stdout.split("\0").slice(1).filter(Boolean);
			if (status !== 1 || files.length === 0)
				throw new Error(`git merge-tree failed: ${stderr.trim()}`);
			return files;
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	};
}

async function mergeInputs(
	http: Http,
	repository: string,
	number: number,
	head: string,
	branch: string,
): Promise<MergeInputs> {
	const comparison = asObject(
		await http.github(
			`/repos/${repository}/compare/${encodeURIComponent(branch)}...${head}?per_page=1`,
		),
	);
	const main = asText(asObject(comparison?.base_commit)?.sha) ?? "";
	const base = asText(asObject(comparison?.merge_base_commit)?.sha) ?? "";
	if (![base, main, head].every((sha) => SHA.test(sha)))
		throw new Error(`GitHub named no merge base for #${number} and ${branch}`);
	return { base, main, head };
}

export async function readEntryMerges(
	http: Http,
	repository: string,
	entries: readonly StuckEntry[],
	conflictingFiles: ConflictingFiles,
): Promise<EntryMerge[]> {
	let mergesLeft = MAX_MERGES_WITH_ENTRIES_AHEAD;
	const read = async ({ number, ahead }: StuckEntry): Promise<EntryMerge> => {
		const pull = asObject(
			await http.github(`/repos/${repository}/pulls/${number}`),
		);
		const head = asText(asObject(pull?.head)?.sha) ?? "";
		const filesAgainst = async (branch: string) =>
			conflictingFiles(
				await mergeInputs(http, repository, number, head, branch),
			);
		const files = await filesAgainst("main");
		if (files.length > 0)
			return { number, state: "conflicts", files, ahead: null };
		const unread: string[] = [];
		for (const entry of ahead) {
			if (mergesLeft === 0) {
				unread.push(
					`#${entry.number} was not tried, at most ${MAX_MERGES_WITH_ENTRIES_AHEAD} merges with entries ahead run per report`,
				);
				break;
			}
			mergesLeft -= 1;
			try {
				const shared = await filesAgainst(entry.branch);
				if (shared.length > 0)
					return {
						number,
						state: "conflicts",
						files: shared,
						ahead: entry.number,
					};
			} catch (error) {
				unread.push(
					`#${entry.number}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		return unread.length > 0
			? { number, state: "unread", reason: unread.join("; ") }
			: { number, state: "merges" };
	};
	const merges: EntryMerge[] = [];
	for (const entry of entries)
		try {
			merges.push(await read(entry));
		} catch (error) {
			merges.push({
				number: entry.number,
				state: "unread",
				reason: error instanceof Error ? error.message : String(error),
			});
		}
	return merges;
}

export function conflictPartner(ahead: number | null): string {
	return ahead === null ? "main" : `#${ahead} ahead of it in the queue`;
}

export async function commentOnConflict(
	http: Http,
	repository: string,
	entry: Readonly<{
		number: number;
		queuedAt: string;
		files: readonly string[];
		ahead: number | null;
	}>,
): Promise<boolean> {
	const path = `/repos/${repository}/issues/${entry.number}/comments`;
	const since = encodeURIComponent(entry.queuedAt);
	for (let page = 1, full = true; full; page += 1) {
		const comments = asList(
			await http.github(`${path}?since=${since}&per_page=100&page=${page}`),
		);
		if (
			comments.some((comment) =>
				asText(asObject(comment)?.body)?.includes(COMMENT_MARKER),
			)
		)
			return false;
		full = comments.length === 100;
	}
	await http.github(path, {
		method: "POST",
		writes: "pull request",
		body: JSON.stringify({
			body: `${COMMENT_MARKER}\nThis pull request is in the merge queue but conflicts with ${entry.ahead === null ? "`main`" : conflictPartner(entry.ahead)}, so the queue builds nothing for it. Conflicting files: ${fileList(entry.files)}.\n\nTo land it, ${conflictAdvice(entry.number, entry.ahead)}.`,
		}),
	});
	return true;
}
