import type { CommandResult } from "@hobo/cli-shell";
import { collectStream, deploymentViewProjection } from "@hobo/control-plane";
import type { YardRuntime } from "@hobo/deployment-client";
import { folderName, PROJECT_FILE, readProjectId } from "./project-id.js";

const GONE: ReadonlySet<string> = new Set(["planned", "destroyed"]);

export async function folderNamedResources(
	store: YardRuntime["store"],
	projectDir: string,
	tenant: string,
): Promise<readonly string[]> {
	if (readProjectId(projectDir) !== undefined) return [];
	const name = folderName(projectDir);
	const history = await collectStream(store, `deployment:${name}`);
	const recorded = deploymentViewProjection.get(
		deploymentViewProjection.fold(
			history.filter((event) => event.tenant === tenant),
		),
		name,
	);
	return Object.entries(recorded?.resources ?? {})
		.filter(([, state]) => !GONE.has(state))
		.map(([resource]) => resource)
		.sort();
}

export async function folderNamedRefusal(
	store: YardRuntime["store"],
	projectDir: string,
	tenant: string,
	command: "up" | "down",
): Promise<CommandResult | undefined> {
	const resources = await folderNamedResources(store, projectDir, tenant);
	if (resources.length === 0) return undefined;
	const name = folderName(projectDir);
	return {
		ok: false,
		status: "rejected",
		code: "HOBO_PROJECT_ID_MISSING",
		message: `hobo ${command}: a deployment is recorded under the folder name "${name}" (${resources.join(", ")}), and this project has no ${PROJECT_FILE} to show whether it is its own. Nothing was changed.`,
		remediation: [
			`If those resources are this project's, run \`hobo import\`: it gives the project an id in ${PROJECT_FILE} and says how to hand the resources to it.`,
			"If they belong to another project with the same folder name, rename this folder and run the command again.",
		],
		data: { command, recordedAs: name, resources },
	};
}
