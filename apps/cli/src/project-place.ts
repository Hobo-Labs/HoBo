import { execFile } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { VerbFlags } from "@hobo/cli-shell";
import {
	type CommandModule,
	type CommandResult,
	type ParsedProjectId,
	PROJECT_FILE,
	readProjectId,
} from "@hobo/commands";

import { defaultHoboHome } from "./hobo-home.js";

export type OwningVerb = "up" | "down" | "erase" | "import";

export interface ProjectPlaceOptions {
	readonly unattended?: boolean;
	readonly env?: NodeJS.ProcessEnv;
}

export function guardProjectPlace<Verb extends OwningVerb>(
	verb: Verb,
	command: CommandModule<Verb>,
	options: ProjectPlaceOptions = {},
): CommandModule<Verb> {
	return {
		...command,
		run: async (input) => {
			const { flags, context, emitProgress } = input;
			const directory = context.projectDir ?? flags.cwd ?? context.cwd;
			if (isPreview(flags) || !existsSync(directory)) return command.run(input);
			const projectDir = realpathSync(directory);
			const places = path.join(defaultHoboHome(options.env), "projects");
			const refusal =
				(await placeRefusal(verb, projectDir, places)) ??
				(verb === "up" && options.unattended && !isTrial(flags)
					? uncommittedRefusal(projectDir)
					: undefined);
			if (refusal !== undefined) return refusal;
			const result = await command.run(input);
			const projectId = readProjectId(projectDir);
			if (projectId !== undefined && (verb === "up" || verb === "import")) {
				mkdirSync(places, { recursive: true });
				writeFileSync(path.join(places, projectId), projectDir);
				if ((await isUntracked(projectDir)) && !(await isBundled(projectDir)))
					emitProgress(
						`Commit ${PROJECT_FILE} (allow it first if git ignores it): a checkout without it is a new project that owns none of these resources.`,
					);
			}
			return result;
		},
	};
}

type OwningFlags = VerbFlags<OwningVerb>;

const isPreview = (flags: OwningFlags): boolean =>
	"whatIf" in flags && flags.whatIf === true;

const isTrial = (flags: OwningFlags): boolean =>
	("anonymous" in flags && flags.anonymous === true) ||
	("temporary" in flags && flags.temporary === true);

async function placeRefusal(
	verb: OwningVerb,
	projectDir: string,
	places: string,
): Promise<CommandResult | undefined> {
	const projectId = readProjectId(projectDir);
	if (projectId === undefined) return lostRefusal(verb, projectDir, places);
	const other =
		(await sameCheckoutCopy(projectDir, projectId)) ??
		(await otherPlace(projectDir, projectId, places));
	if (other === undefined || (await isBundled(projectDir))) return undefined;
	return refuse(
		verb,
		"HOBO_PROJECT_COPIED",
		`this project and ${other} hold the same project id, so each could change or delete the other's resources.`,
		[
			`If this folder is a copy, delete its ${PROJECT_FILE}; \`hobo up\` then gives it an id and resources of its own.`,
			`If it is the original, delete ${PROJECT_FILE} in ${other} instead.`,
			`If both are one project, remove the folder you no longer use, or delete ${path.join(places, projectId)} to deploy from this one.`,
		],
	);
}

function lostRefusal(
	verb: OwningVerb,
	projectDir: string,
	places: string,
): CommandResult | undefined {
	const lost = existsSync(places)
		? readdirSync(places).find(
				(id) => readFileSync(path.join(places, id), "utf8") === projectDir,
			)
		: undefined;
	if (lost === undefined) return undefined;
	return refuse(
		verb,
		"HOBO_PROJECT_ID_LOST",
		`this folder was deployed as ${lost}, but its ${PROJECT_FILE} is gone.`,
		[
			`Restore ${PROJECT_FILE} from version control, or write {"projectId":"${lost}"} to it.`,
			`If another project lives in this folder now, delete ${path.join(places, lost)}.`,
		],
	);
}

function uncommittedRefusal(projectDir: string): CommandResult | undefined {
	if (readProjectId(projectDir) !== undefined) return undefined;
	return refuse(
		"up",
		"HOBO_PROJECT_ID_UNCOMMITTED",
		`this checkout has no ${PROJECT_FILE}, and an id made up in CI would be lost with it: the next run would deploy a second copy.`,
		[
			`Run \`hobo up\` once on your machine and commit ${PROJECT_FILE}, then run CI again.`,
		],
	);
}

function refuse(
	verb: OwningVerb,
	code: string,
	reason: string,
	remediation: readonly string[],
): CommandResult {
	return {
		ok: false,
		status: "rejected",
		code,
		message: `hobo ${verb}: ${reason} Nothing was changed.`,
		remediation: [...remediation],
		data: { command: verb },
	};
}

async function sameCheckoutCopy(
	projectDir: string,
	projectId: ParsedProjectId,
): Promise<string | undefined> {
	const top = await git(projectDir, "rev-parse", "--show-toplevel");
	if (top === undefined) return undefined;
	const holders = await git(
		top,
		"grep",
		"-lzF",
		"--untracked",
		projectId,
		"--",
		`*${PROJECT_FILE}`,
	);
	return holders
		?.split("\0")
		.filter((file) => file !== "")
		.map((file) => path.resolve(top, file, "../.."))
		.find((directory) => directory !== projectDir);
}

async function otherPlace(
	projectDir: string,
	projectId: ParsedProjectId,
	places: string,
): Promise<string | undefined> {
	const record = path.join(places, projectId);
	if (!existsSync(record)) return undefined;
	const recorded = readFileSync(record, "utf8");
	if (
		recorded === projectDir ||
		!existsSync(path.join(recorded, PROJECT_FILE)) ||
		readProjectId(recorded) !== projectId ||
		(await sameRepository(recorded, projectDir))
	)
		return undefined;
	return recorded;
}

async function sameRepository(left: string, right: string): Promise<boolean> {
	const [leftOrigin, rightOrigin] = await Promise.all([
		originOf(left),
		originOf(right),
	]);
	if (leftOrigin !== undefined && rightOrigin !== undefined)
		return leftOrigin === rightOrigin;
	const [leftRoot, rightRoot] = await Promise.all([
		rootCommits(left),
		rootCommits(right),
	]);
	return leftRoot !== undefined && leftRoot === rightRoot;
}

async function originOf(directory: string): Promise<string | undefined> {
	const url = await git(directory, "config", "--get", "remote.origin.url");
	return url
		?.replace(/^[a-z+]+:\/\//u, "")
		.replace(/^[^@/]*@/u, "")
		.replace(/^([^/:]+):/u, "$1/")
		.replace(/\/$/u, "")
		.replace(/\.git$/u, "")
		.toLowerCase();
}

const rootCommits = (directory: string) =>
	git(directory, "rev-list", "--max-parents=0", "HEAD");

async function isUntracked(projectDir: string): Promise<boolean> {
	const inside = await git(projectDir, "rev-parse", "--show-toplevel");
	return (
		inside !== undefined &&
		(await git(projectDir, "ls-files", "--error-unmatch", PROJECT_FILE)) ===
			undefined
	);
}

async function isBundled(projectDir: string): Promise<boolean> {
	const [{ cdProjectDir }, { ciProjectDir }] = await Promise.all([
		import("@hobo/cd"),
		import("@hobo/ci"),
	]);
	return [cdProjectDir(), ciProjectDir()].includes(projectDir);
}

async function git(
	cwd: string,
	...args: readonly string[]
): Promise<string | undefined> {
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
	);
	try {
		const { stdout } = await promisify(execFile)("git", [...args], {
			cwd,
			env,
			timeout: 10_000,
		});
		return stdout.trim();
	} catch {
		return undefined;
	}
}
