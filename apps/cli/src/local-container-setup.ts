import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isJsonString, parseJsonValue } from "./json.js";
import {
	inspectVolumes,
	LocalContainerStartError,
	LocalContainerUnhealthyError,
} from "./local-container-engine.js";
import type { LocalContainerPlan } from "./local-container-plan.js";

type Plan = Pick<
	LocalContainerPlan,
	"id" | "projectName" | "approval" | "plan"
>;

function recordPath(hoboHome: string, id: string) {
	return join(hoboHome, "local-containers", `${id}.setup.json`);
}

async function readRecord(path: string) {
	try {
		const value = parseJsonValue(await readFile(path, "utf8"));
		return Array.isArray(value) ? value.filter(isJsonString) : [];
	} catch {
		return [];
	}
}

export async function clearSetupRecord(hoboHome: string, id: string) {
	await rm(recordPath(hoboHome, id), { force: true }).catch(() => undefined);
}

function pendingVolumes({ plan }: Plan, pending: ReadonlySet<string>) {
	return new Set(
		Object.entries(plan.services).flatMap(([name, { volumes = [] }]) =>
			pending.has(name)
				? volumes.flatMap(({ type, source }) =>
						type === "volume" && source !== undefined ? [source] : [],
					)
				: [],
		),
	);
}

function unfinishedSetup(
	error: LocalContainerUnhealthyError,
	names: readonly string[],
) {
	return new LocalContainerStartError(
		error.reason,
		`An earlier first start of this app did not finish, so a database in ${names.join(", ")} can be incomplete, and \`hobo up\` cannot repair it. Stored data was kept. Only if the database never started and nothing stored there is needed, run \`docker volume rm ${names.join(" ")}\`, which deletes all of that data, then \`hobo up\`. Otherwise keep the data and correct the service`,
		{ cause: error },
	);
}

export async function trackFirstSetup<T>(
	hoboHome: string,
	project: Plan,
	start: () => Promise<T>,
	inspect = inspectVolumes,
): Promise<T> {
	const { id, projectName, approval, plan } = project;
	const adopted = new Set(approval.destination?.adoptedVolumes);
	const keys = Object.keys(plan.volumes).filter((key) => !adopted.has(key));
	if (!keys.length) return start();
	const path = recordPath(hoboHome, id);
	const save = (volumes: readonly string[]) =>
		writeFile(path, JSON.stringify(volumes), { mode: 0o600 });
	const existing = await inspect(projectName);
	const created = keys.filter(
		(key) => !existing.some(({ name }) => name === `${projectName}_${key}`),
	);
	const unfinished = (await readRecord(path)).filter(
		(key) => keys.includes(key) && !created.includes(key),
	);
	if (created.length) await save([...unfinished, ...created]);
	let result: T;
	try {
		result = await start();
	} catch (error) {
		if (!(error instanceof LocalContainerUnhealthyError)) throw error;
		const pending = pendingVolumes(project, error.pending);
		if (created.length)
			await save([
				...unfinished,
				...created.filter((key) => pending.has(key)),
			]).catch(() => undefined);
		if (!error.failed || !unfinished.length) throw error;
		const suspects = unfinished.filter((key) => pending.has(key));
		throw unfinishedSetup(
			error,
			(suspects.length ? suspects : unfinished).map(
				(key) => `${projectName}_${key}`,
			),
		);
	}
	await clearSetupRecord(hoboHome, id);
	return result;
}
