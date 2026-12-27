import { execFileSync } from "node:child_process";
import {
	type ProofSelection,
	proofSelection,
} from "../checks/proof-scripts.mts";
import type { Outcome } from "./manual-lanes.mts";
import type { Verdict } from "./signal-issues.mts";

export const PROOF_LANE = "state-machine-verification";
const RECENT_PASS_MS = 24 * 60 * 60 * 1000;

function git(directory: string, ...args: readonly string[]): string {
	return execFileSync("git", args, {
		cwd: directory,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function hasCommit(directory: string, sha: string): boolean {
	try {
		git(directory, "cat-file", "-e", `${sha}^{commit}`);
		return true;
	} catch {
		return false;
	}
}

export function changedSince(sha: string, directory = "."): readonly string[] {
	if (!/^[0-9a-f]{40}$/u.test(sha))
		throw new Error(`the last pass names no commit: "${sha}"`);
	const sparse = git(
		directory,
		"config",
		"--type=bool",
		"--default=false",
		"--get",
		"core.sparseCheckout",
	);
	if (sparse.trim() === "true")
		throw new Error(
			"proof inputs need the whole tree, but this checkout is sparse",
		);
	if (!hasCommit(directory, sha))
		git(directory, "fetch", "--quiet", "--depth=1", "origin", sha);
	return git(
		directory,
		"diff",
		"--name-only",
		"--no-renames",
		"-z",
		sha,
		"HEAD",
	)
		.split("\0")
		.filter((path) => path !== "");
}

export function proofInputsVerdict(
	lane: Readonly<{ id: string; pass: Outcome | undefined; command: string }>,
	nowMs: number,
	changesSince: (sha: string) => readonly string[] = changedSince,
	select: (changed: readonly string[]) => ProofSelection = proofSelection,
): Verdict {
	const { id, pass } = lane;
	const run = `Run them: \`${lane.command}\``;
	if (!pass)
		return {
			state: "breach",
			summary: `formal proofs: ${id} has never passed on main`,
			evidence: [run],
		};
	const since = `since ${id} last passed on commit ${pass.sha.slice(0, 8)}`;
	const changed = changesSince(pass.sha);
	const files = `${changed.length} files changed since [that pass](${pass.url})`;
	const selection = changed.length === 0 ? undefined : select(changed);
	if (!selection?.needed)
		return {
			state: "clear",
			summary: `no input of a formal proof changed on main ${since}`,
			evidence: [files],
		};
	const { reason, skills, scripts } = selection;
	const proofs = skills === "all" ? [] : [...skills, ...scripts];
	const passIsRecent = nowMs - Date.parse(pass.at) <= RECENT_PASS_MS;
	return {
		state: passIsRecent ? "clear" : "breach",
		summary: `formal proofs: inputs of ${skills === "all" ? "every proof" : `${proofs.length} proof(s)`} changed on main ${since}, ${passIsRecent ? "less" : "more"} than 24 hours ago`,
		evidence: [
			`${files}: ${reason}`,
			...proofs.map((proof) => `\`${proof}\``),
			run,
		],
	};
}
