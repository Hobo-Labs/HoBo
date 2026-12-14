import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { asObject, asText, parseJson } from "../ci/attestation.mts";

type Run = (command: string, ...args: string[]) => string;

function pull(number: string, run: Run) {
	const data = asObject(
		parseJson(
			run(
				"gh",
				"pr",
				"view",
				number,
				"--repo",
				"Hobo-Labs/HoBo",
				"--json",
				"state,headRefName,baseRefName,headRefOid,mergeCommit,isCrossRepository,isDraft",
			),
		),
	);
	const head = asText(data?.headRefOid);
	const branch = asText(data?.headRefName);
	if (
		data?.isCrossRepository !== false ||
		!head?.match(/^[a-f0-9]{40}$/u) ||
		!branch ||
		branch === "main"
	)
		throw new Error("Expected a HoBo branch");
	return {
		head,
		branch,
		base: asText(data.baseRefName),
		state: data.state,
		draft: data.isDraft,
		merge: asText(asObject(data.mergeCommit)?.oid),
	};
}

export function advanceStack(args: readonly string[], run: Run) {
	const [parentNumber, childNumber, mode] = args;
	if (
		!parentNumber?.match(/^[1-9]\d*$/u) ||
		!childNumber?.match(/^[1-9]\d*$/u) ||
		parentNumber === childNumber ||
		args.length > 3 ||
		(mode !== undefined && mode !== "--apply")
	)
		throw new Error(
			"Usage: node scripts/dev/advance-stack.mts PARENT CHILD [--apply]",
		);
	const git = (...argv: string[]) => run("git", ...argv).trim();
	const origin = git("remote", "get-url", "origin");
	if (
		!/^(https:\/\/github\.com\/|git@github\.com:)Hobo-Labs\/HoBo(\.git)?$/iu.test(
			origin,
		) ||
		git("remote", "get-url", "--push", "origin") !== origin
	)
		throw new Error("Expected HoBo origin");
	const parent = pull(parentNumber, run);
	const child = pull(childNumber, run);
	const squash = parent.merge;
	if (
		parent.state !== "MERGED" ||
		parent.base !== "main" ||
		!squash?.match(/^[a-f0-9]{40}$/u)
	)
		throw new Error("Parent must have merged into main");
	if (
		child.state !== "OPEN" ||
		child.draft !== false ||
		![parent.branch, "main"].includes(child.base ?? "")
	)
		throw new Error(
			"Expected a reviewed, ready child targeting the parent or main",
		);
	function checkout() {
		if (
			git("status", "--porcelain") ||
			git("branch", "--show-current") !== child.branch
		)
			throw new Error("Expected a clean checkout of the child");
		return git("rev-parse", "HEAD");
	}
	if (checkout() !== child.head) throw new Error("Child head changed");
	function fetchBase() {
		git("fetch", "origin", "refs/heads/main:refs/remotes/origin/main");
		return git("rev-parse", "origin/main");
	}
	const base = fetchBase();
	git("merge-base", "--is-ancestor", squash, base);
	git("merge-base", "--is-ancestor", parent.head, child.head);
	const tree = (commit: string) => git("rev-parse", `${commit}^{tree}`);
	const mergeTree = (left: string, right: string) =>
		git("merge-tree", "--write-tree", left, right);
	if (mergeTree(`${squash}^`, parent.head) !== tree(squash))
		throw new Error("Squash tree differs from reviewed parent");
	const candidate = mergeTree(child.head, base);
	const diff = (from: string, to: string) =>
		run(
			"git",
			"diff",
			"--raw",
			"--no-abbrev",
			"--no-renames",
			"-z",
			from,
			to,
			"--",
		);
	const delta = diff(parent.head, child.head);
	if (!delta || delta !== diff(base, candidate))
		throw new Error("Child delta changed. Review the new base manually.");
	git("diff", "--check", base, candidate);
	const summary = git("diff", "--stat", base, candidate);
	if (!mode) return summary;
	git("merge", "--signoff", "--no-edit", base);
	const head = checkout();
	if (tree(head) !== candidate) throw new Error("Unexpected merge result");
	run("pnpm", "agent:check", "--", "--promotion", `--base=${base}`);
	const current = pull(childNumber, run);
	if (
		JSON.stringify(current) !== JSON.stringify(child) ||
		fetchBase() !== base ||
		checkout() !== head
	)
		throw new Error("Stack moved during validation");
	if (child.base !== "main")
		run(
			"gh",
			"pr",
			"edit",
			childNumber,
			"--repo",
			"Hobo-Labs/HoBo",
			"--base",
			"main",
		);
	if (head !== child.head)
		git("push", "origin", `${head}:refs/heads/${child.branch}`);
	return summary;
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	console.log(
		advanceStack(
			process.argv.slice(2),
			(command, ...args) =>
				execFileSync(command, args, {
					encoding: "utf8",
					stdio: command === "pnpm" ? "inherit" : ["ignore", "pipe", "inherit"],
				}) ?? "",
		),
	);
}
