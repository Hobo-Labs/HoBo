import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";

export type UnpinnedNodeFinding = { file: string; line: number; text: string };

const SHELL_ENTRYPOINTS = [".githooks", "scripts/checks/state-machine.sh"];
const HOOK_CONFIGS = [
	".claude/settings.json",
	".codex/hooks.json",
	".cursor/hooks.json",
	".gemini/settings.json",
	".github/hooks",
];

const IN_PROCESS_HOOKS: ReadonlySet<string> = new Set([
	"bindle-context.mts",
	"completion-hook.mts",
	"hook-before-edit.mjs",
	"hook.mjs",
	"owner-ask-hook.mts",
	"secret-policy.mts",
]);

const NODE_COMMAND = /(?:^|[\s;&|"'(`])node\s/u;
const PIN_CALL = /^\s*use_pinned_node\s/u;
const POWERSHELL_COMMAND = /^\s*"powershell"\s*:/u;
const SCRIPT = /[\w./-]+\.(?:[cm]?[jt]s)\b/gu;

function startsUnpinnedLane(line: string): boolean {
	if (
		!NODE_COMMAND.test(line) ||
		POWERSHELL_COMMAND.test(line) ||
		line.includes("scripts/dev/with-pinned-node.sh")
	)
		return false;
	const scripts = line.match(SCRIPT) ?? [];
	return (
		scripts.length === 0 ||
		scripts.some((script) => !IN_PROCESS_HOOKS.has(basename(script)))
	);
}

export function unpinnedNodeFindings(
	file: string,
	text: string,
): UnpinnedNodeFinding[] {
	const lines = text.split("\n");
	const pinned = file.endsWith(".json")
		? -1
		: lines.findIndex((line) => PIN_CALL.test(line));
	return lines.flatMap((line, index) => {
		const unpinned = file.endsWith(".json")
			? startsUnpinnedLane(line)
			: NODE_COMMAND.test(line) && (pinned < 0 || index < pinned);
		return unpinned ? [{ file, line: index + 1, text: line.trim() }] : [];
	});
}

export function trackedUnpinnedNodeFindings(
	staged: boolean,
): UnpinnedNodeFinding[] {
	const files = execFileSync(
		"git",
		["ls-files", "-z", "--", ...SHELL_ENTRYPOINTS, ...HOOK_CONFIGS],
		{ encoding: "utf8" },
	)
		.split("\0")
		.filter((file) => file !== "" && (staged || existsSync(file)));
	return files.flatMap((file) =>
		unpinnedNodeFindings(
			file,
			staged
				? execFileSync("git", ["show", `:${file}`], { encoding: "utf8" })
				: readFileSync(file, "utf8"),
		),
	);
}
