import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { z } from "zod";
import { LANE_DIR, type Lane, loadLanes } from "../ci/ci-lanes.mts";
import { selectRelevantChecks } from "../dev/relevant-check-policy.ts";
import { GIT_OUTPUT_MAX_BUFFER } from "../lib/git-output.ts";
import { rootUnitTaskNames } from "../lib/unit-test-selection.ts";
import type { LedgerFindings } from "./ledger-findings.mts";

type Scripts = Readonly<Record<string, string>>;

const CHECK_NAME =
	/(?:^|[:-])(?:check|eval|guard|lint|test|typecheck|validate|verify)(?::|$)/u;
const LIFECYCLE_HOOK = /^(?:pre|post)/u;
const ROOT_INVOCATION =
	/(?:^|[\s"'`(;&|=])(?:pnpm(?:\s+-\S+)*\s+(?:run\s+)?|npm\s+run\s+|node\s+--run\s+)([a-z][\w:.-]*)/gmu;
const ROOT_TASK = /\/\/#([\w:.-]+)/gu;
const COMMENT_LINE = /^\s*#.*$/gmu;
const PINNED_NODE = /^sh scripts\/dev\/with-pinned-node\.sh /u;
const TURBO_RUN = /\bturbo run ([^\n]*)/gu;
const TURBO_ALIAS = /^(?:pnpm exec )?turbo run /u;
const TURBO_TASK = /^[a-z][\w:-]*$/u;
const COMMAND_BREAK = /\n|&&|\|\||[;|]/u;
const CHECK_GROUP = /^node scripts\/dev\/verify-checks\.mts (.+)$/u;

const TurboTasks = z.object({
	tasks: z.record(
		z.string(),
		z.object({ dependsOn: z.array(z.string()).default([]) }),
	),
});

const AUTOMATIC_EVENTS = [
	"merge_group",
	"pull_request",
	"schedule",
	"workflow_run",
];

const LOCAL_GATE =
	"agent:check or the pre-commit hook runs it before CI for the changes it covers";
const ENTRY_POINT =
	"another way to start checks that CI starts through its own lanes";
const CHOSEN_TESTS =
	"runs the tests a developer names; CI runs each suite through its package or the root tests";

export const LOCAL_ONLY_COMMANDS = {
	"actions:lint": LOCAL_GATE,
	"architecture:guard:staged": LOCAL_GATE,
	"check:changed:build": ENTRY_POINT,
	"check:relevant:staged": ENTRY_POINT,
	"ci:parity-scorecard:check": LOCAL_GATE,
	"codegen:check":
		"compares every package; codegen:check:affected compares the affected ones in CI",
	"docs:cli-lint": "lint:docs runs the same check in CI",
	"eval:agent:live":
		"a live model evaluation needs credentials and paid calls, so a person starts it",
	"eval:agent:mock":
		"names the agent evaluations of the CD, CI and CLI apps; each one also runs in its package's own test script",
	"eval:hand-off-transcript":
		"audits the one transcript its caller names, which CI does not have",
	"fleet:verify":
		"runs every fleet outcome, a ten-minute soak and the full repository gate among them; CI runs the suites of each outcome in their own lanes, and no lane runs the soak",
	"generated:guard": LOCAL_GATE,
	"lint:bench": "times the linters and refuses nothing",
	"lint:code": "lint:all runs the same engine in CI",
	"lint:code:fix": "rewrites files; lint:all checks them in CI",
	"lint:docs:changed": "lint:docs checks every document in CI",
	"lint:docs:staged": LOCAL_GATE,
	"lint:lanes":
		"starts the lint lanes together; CI starts the ones a change selects",
	"lint:slop": "lint:all runs the same engine in CI",
	"lint:slop:changed": "lint:all runs the same rules in CI",
	"optimizexp:check": LOCAL_GATE,
	"ruleset:check":
		"compares the live repository ruleset with the committed one before someone edits either",
	"test:attestation":
		"names the signed local run tests agent:check selects; the scripts-tests lane runs the same files",
	"test:chaos":
		"names the fault suites together; each one also runs in its package's own test script",
	"test:ci-parity": LOCAL_GATE,
	"test:contract:consumer:root":
		"names root contract files; the root tests and each package's own test script run the same files",
	"test:contract:provider:packages":
		"names the provider contracts; each one also runs in its package's own test script",
	"test:component":
		"names the real-browser suite; it also runs in its package's own test script",
	"test:fast": CHOSEN_TESTS,
	"test:file": CHOSEN_TESTS,
	"test:fuzz:nightly": "prints the Docker fuzzing plan and runs no check",
	"test:name": CHOSEN_TESTS,
	"test:oracles":
		"checks every mutant for hours; the cd-mutation lane samples four of its packages, and the laws run in each package's own test script",
	"test:smoke": CHOSEN_TESTS,
	"test:unit:quiet": "test:unit runs the same suites in CI",
	"test:visual":
		"names the rendered store form suite; it also runs in the CLI's own test script",
	"test:watch": CHOSEN_TESTS,
	"typecheck:skills": LOCAL_GATE,
	"validate:final": ENTRY_POINT,
	"validate:local": ENTRY_POINT,
	"verify:build": ENTRY_POINT,
	"verify:contracts": ENTRY_POINT,
	"verify:extended": ENTRY_POINT,
	"verify:full": ENTRY_POINT,
	"verify:state-machines:tlc":
		"compares two model checkers after a checker upgrade; the state-machine-verification lane runs the models",
	"verify:steps": ENTRY_POINT,
} satisfies Scripts;

export function invokedCommands(text: string): string[] {
	const group = CHECK_GROUP.exec(text)?.[1]?.split(" ") ?? [];
	const live = text.replace(COMMENT_LINE, "");
	return [
		...group,
		...[...live.matchAll(ROOT_INVOCATION), ...live.matchAll(ROOT_TASK)].flatMap(
			([, name]) => name ?? [],
		),
	];
}

function onlyStartsCommands(command: string): boolean {
	return (
		CHECK_GROUP.test(command) ||
		command
			.split(" && ")
			.every((part) => /^(?:pnpm run|node --run) [\w:.-]+$/u.test(part))
	);
}

function turboTasks(text: string): string[] {
	return [...text.replace(COMMENT_LINE, "").matchAll(TURBO_RUN)].flatMap(
		([, words = ""]) =>
			words.split(/\s+/u).filter((word) => TURBO_TASK.test(word)),
	);
}

export function reachedCommands(
	scripts: Scripts,
	callers: readonly string[],
): ReadonlySet<string> {
	const reached = new Set<string>();
	const visit = (text: string): void => {
		for (const name of invokedCommands(text)) {
			const command = scripts[name];
			if (command === undefined || reached.has(name)) continue;
			reached.add(name);
			visit(command);
		}
	};
	for (const caller of callers) visit(caller);
	const texts = [
		...callers,
		...[...reached].map((name) => scripts[name] ?? ""),
	];
	const tasks = new Set(texts.flatMap(turboTasks));
	const run = texts
		.flatMap((text) => text.replace(COMMENT_LINE, "").split(COMMAND_BREAK))
		.map((command) => ` ${command.trim()}`);
	for (const [name, script] of Object.entries(scripts)) {
		const command = script.replace(PINNED_NODE, "");
		const alias = TURBO_ALIAS.test(command) ? turboTasks(command) : [];
		if (
			run.some((text) => text.endsWith(` ${command}`)) ||
			(alias.length > 0 && alias.every((task) => tasks.has(task)))
		)
			reached.add(name);
	}
	return reached;
}

export function unreachedCommandFindings(
	scripts: Scripts,
	callers: readonly string[],
	localOnly: Scripts = LOCAL_ONLY_COMMANDS,
): LedgerFindings {
	const reached = reachedCommands(scripts, callers);
	const unreached = Object.entries(scripts).filter(
		([name, command]) =>
			CHECK_NAME.test(name) &&
			!LIFECYCLE_HOOK.test(name) &&
			!reached.has(name) &&
			!onlyStartsCommands(command),
	);
	return {
		refused: unreached.flatMap(([name]) =>
			localOnly[name]?.trim()
				? []
				: [`${name}: no workflow or CI lane runs this command`],
		),
		leftover: Object.keys(localOnly).flatMap((name) =>
			unreached.some(([unreachedName]) => unreachedName === name)
				? []
				: [
						`${name}: declared local-only, but ${scripts[name] === undefined ? "package.json has no such command" : "CI already runs it"}`,
					],
		),
	};
}

export function startsWithoutAPerson(workflow: string): boolean {
	const [, block = ""] =
		/^on:[^\n]*\n((?:(?:[ #].*)?\n)+)/mu.exec(workflow) ?? [];
	const events = new Map(
		block
			.split(/^ {2}(?=\w)/mu)
			.slice(1)
			.map((event) => [event.slice(0, event.indexOf(":")), event]),
	);
	const push = events.get("push");
	return (
		AUTOMATIC_EVENTS.some((event) => events.has(event)) ||
		(push !== undefined &&
			(/^ {4}branches:.*\bmain\b/mu.test(push) ||
				/^ {4}branches:\n(?: {6}- .*\n)*? {6}- ["']?main["']?$/mu.test(push) ||
				!/^ {4}(?:branches|tags):/mu.test(push)))
	);
}

export function lanesWithoutAPerson<
	const Source extends Pick<Lane, "id" | "events">,
>(lanes: readonly Source[], workflows: readonly string[]): Source[] {
	return lanes.filter(
		({ id, events }) =>
			events.some((event) => event !== "workflow_dispatch") ||
			workflows.some(
				(text) =>
					text.includes(`${LANE_DIR}/${id}.sh`) || text.includes(`'${id}'`),
			),
	);
}

export function ciCallers(
	started: "by any trigger" | "without a person" = "by any trigger",
): string[] {
	const unattended = started === "without a person";
	const workflows = globSync(".github/workflows/*.{yml,yaml}")
		.map((file) => readFileSync(file, "utf8"))
		.filter((text) => !unattended || startsWithoutAPerson(text));
	const lanes = loadLanes();
	const files = [
		...globSync(".github/actions/**/*.{yml,yaml}"),
		...globSync(".mise/tasks/*.toml"),
		"mise.toml",
		...globSync(`{scripts/ci,${LANE_DIR}/lib}/*.sh`),
		...(unattended ? lanesWithoutAPerson(lanes, workflows) : lanes).flatMap(
			({ id }) => globSync(`${LANE_DIR}/${id}{,.scope}.sh`),
		),
	];
	const tracked = execFileSync("git", ["ls-files"], {
		encoding: "utf8",
		maxBuffer: GIT_OUTPUT_MAX_BUFFER,
	})
		.split("\n")
		.filter(Boolean);
	const { checks } = selectRelevantChecks({
		files: tracked,
		base: "HEAD",
		promotion: true,
		workspacePackageExists: () => false,
		importsTsAutocode: () => false,
	});
	const { tasks } = TurboTasks.parse(
		JSON.parse(readFileSync("turbo.json", "utf8")),
	);
	const rootTasks = [
		...rootUnitTaskNames,
		...checks.flatMap(({ args }) => args.map((arg) => `//#${arg}`)),
	].filter((task) => task in tasks);
	return [
		...workflows,
		...files.map((file) => readFileSync(file, "utf8")),
		...checks.map(({ command, args }) => [command, ...args].join(" ")),
		...rootTasks.flatMap((task) => [task, ...(tasks[task]?.dependsOn ?? [])]),
	];
}
