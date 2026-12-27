import type { CommandResult } from "@hobo/cli-shell";
import {
	collectStream,
	type DeploymentAccessScope,
	deploymentViewProjection,
	foldDeploymentOwnership,
	mayAccessDeployment,
} from "@hobo/control-plane";
import { hasHostingCustody, type YardRuntime } from "@hobo/deployment-client";
import { folderName, PROJECT_FILE, readProjectId } from "./project-id.js";

const GONE: ReadonlySet<string> = new Set(["planned", "destroyed"]);

export async function folderNamedDeployment(
	store: YardRuntime["store"],
	projectDir: string,
	scope: DeploymentAccessScope,
	command: "up" | "down" | "import",
): Promise<{ resources: readonly string[]; refusal?: CommandResult }> {
	if (readProjectId(projectDir) !== undefined) return { resources: [] };
	const name = folderName(projectDir);
	const history = (await collectStream(store, `deployment:${name}`)).filter(
		(event) => event.tenant === scope.tenant,
	);
	if (history.length === 0) return { resources: [] };
	if (
		!mayAccessDeployment(
			foldDeploymentOwnership(history),
			scope.actor,
			scope.identity,
		)
	)
		return {
			resources: [],
			refusal: {
				ok: false,
				status: "denied",
				code:
					command === "import"
						? "HOBO_IMPORT_DENIED"
						: "HOBO_DEPLOYMENT_DENIED",
				message: `hobo ${command}: the deployment recorded under this folder name belongs to a different account.`,
				remediation: [
					"Sign in as its owner or rename the folder if this is a different project.",
				],
				data: { command },
			},
		};
	if (hasHostingCustody(history))
		return {
			resources: [],
			refusal: {
				ok: false,
				status: "needs-human",
				code: "HOBO_HOSTING_AUTHORITY_REQUIRED",
				message: `hobo ${command}: the deployment recorded under this folder name has a hosting budget. Nothing was changed.`,
				remediation: [
					"Reconnect the owning Yard supervisor and resolve the original reservation before assigning a project id.",
				],
				data: { command },
			},
		};
	const recorded = deploymentViewProjection.get(
		deploymentViewProjection.fold(history),
		name,
	);
	const resources = Object.entries(recorded?.resources ?? {})
		.filter(([, state]) => !GONE.has(state))
		.map(([resource]) => resource)
		.sort();
	return { resources };
}

export async function folderNamedRefusal(
	store: YardRuntime["store"],
	projectDir: string,
	scope: DeploymentAccessScope,
	command: "up" | "down",
): Promise<CommandResult | undefined> {
	const { resources, refusal } = await folderNamedDeployment(
		store,
		projectDir,
		scope,
		command,
	);
	if (refusal || resources.length === 0) return refusal;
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
