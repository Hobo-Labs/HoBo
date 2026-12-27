import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	linkSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { CliError } from "@hobo/cli-shell";
import {
	checkProjectFile,
	type ParsedProjectId,
	parseProjectId,
} from "../_generated/cue/cli/parse.js";

export type { ParsedProjectId } from "../_generated/cue/cli/parse.js";

export const PROJECT_FILE = ".hobo/project.json";

export type UnsavedProjectId = `unsaved-${string}`;

export function readProjectId(projectDir: string): ParsedProjectId | undefined {
	const location = path.join(projectDir, PROJECT_FILE);
	if (!existsSync(location)) return undefined;
	const file = checkProjectFile(jsonOrNull(readFileSync(location, "utf8")));
	if (!file.ok)
		throw new CliError(
			`${PROJECT_FILE} does not hold a project id, so HoBo cannot tell which resources are this project's.`,
			1,
			"HOBO_PROJECT_FILE_INVALID",
			[
				`Restore ${PROJECT_FILE} from version control. Deleting it makes this a new project that owns none of the deployed resources.`,
			],
		);
	return parseProjectId(file.value.projectId);
}

function jsonOrNull(text: string) {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

export function saveProjectId(projectDir: string): ParsedProjectId {
	const saved = readProjectId(projectDir);
	if (saved !== undefined) return saved;
	const projectId = parseProjectId(
		`project-${randomUUID().replaceAll("-", "")}`,
	);
	const file = path.join(projectDir, PROJECT_FILE);
	mkdirSync(path.dirname(file), { recursive: true });
	const draft = `${file}.${projectId}`;
	writeFileSync(draft, `${JSON.stringify({ projectId }, null, "\t")}\n`);
	try {
		linkSync(draft, file);
	} catch (error) {
		if (!existsSync(file)) throw error;
		return saveProjectId(projectDir);
	} finally {
		rmSync(draft, { force: true });
	}
	return projectId;
}

export function deploymentIdFor(
	projectDir: string,
): ParsedProjectId | UnsavedProjectId {
	return readProjectId(projectDir) ?? unsavedProjectId(projectDir);
}

function unsavedProjectId(projectDir: string): UnsavedProjectId {
	const place = createHash("sha256").update(canonical(projectDir));
	return `unsaved-${place.digest("hex").slice(0, 32)}`;
}

function canonical(projectDir: string): string {
	try {
		return realpathSync(projectDir);
	} catch {
		return path.resolve(projectDir);
	}
}

export function folderName(projectDir: string): string {
	return path
		.basename(projectDir)
		.toLowerCase()
		.replace(/[^a-z0-9-]/g, "-");
}
