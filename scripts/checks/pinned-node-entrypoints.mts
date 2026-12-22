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

const ROOT_MANIFEST = "package.json";
const PINNED_NODE_WRAPPER = "scripts/dev/with-pinned-node.sh";
const ROOT_LANE =
	/^(?:node (?:\S+ )*?scripts\/(?:dev\/(?:preflight\.mts agent:check|run-changed-tests\.mts|run-tests\.ts|run-unit-tests\.ts|validate-local\.mts|verify-full\.mts)|ci\/local-attest\.mts)|vitest run|(?:pnpm exec )?turbo run test)/u;
const TURBO_ONLY_SCRIPT = /^test:unit:root:\d+$/u;
const NODE_COMMAND = /(?:^|[\s;&|"'(`])node\s/u;
const PIN_CALL = /^\s*use_pinned_node\s/u;
const POWERSHELL_COMMAND = /^\s*"powershell"\s*:/u;
const SCRIPT = /[\w./-]+\.(?:[cm]?[jt]s)\b/gu;

function startsUnpinnedLane(line: string): boolean {
	if (
		!NODE_COMMAND.test(line) ||
		POWERSHELL_COMMAND.test(line) ||
		line.includes(PINNED_NODE_WRAPPER)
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

export function unpinnedRootLanes(text: string): UnpinnedNodeFinding[] {
	const manifest: { scripts?: Record<string, string> } = JSON.parse(text);
	const lines = text.split("\n");
	return Object.entries(manifest.scripts ?? {}).flatMap(([name, script]) =>
		!TURBO_ONLY_SCRIPT.test(name) &&
		script.split(" && ").some((command) => ROOT_LANE.test(command))
			? [
					{
						file: ROOT_MANIFEST,
						line:
							lines.findIndex((line) =>
								line.trimStart().startsWith(`${JSON.stringify(name)}: `),
							) + 1,
						text: `${name}: ${script}`,
					},
				]
			: [],
	);
}

export function trackedUnpinnedNodeFindings(
	staged: boolean,
): UnpinnedNodeFinding[] {
	const files = execFileSync(
		"git",
		[
			"ls-files",
			"-z",
			"--",
			ROOT_MANIFEST,
			...SHELL_ENTRYPOINTS,
			...HOOK_CONFIGS,
		],
		{ encoding: "utf8" },
	)
		.split("\0")
		.filter((file) => file !== "" && (staged || existsSync(file)));
	const read = (file: string) =>
		staged
			? execFileSync("git", ["show", `:${file}`], { encoding: "utf8" })
			: readFileSync(file, "utf8");
	return files.flatMap((file) =>
		file === ROOT_MANIFEST
			? unpinnedRootLanes(read(file))
			: unpinnedNodeFindings(file, read(file)),
	);
}
