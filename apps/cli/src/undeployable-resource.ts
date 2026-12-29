import { createCloudflareProvider } from "@hobo/cloud-cloudflare";
import {
	createFixtureSession,
	createYardClient,
	deploymentIdFor,
	loadProjectManifest,
	loadSession,
	type YardRuntime,
} from "@hobo/commands";
import { selectPulumiEstateAdapter } from "./platform/compose.js";
import { realizePlannedResource } from "./pulumi-iac-provider.js";

export async function undeployableResourceRefusal(
	runtime: YardRuntime,
	projectDir: string,
	options: {
		readonly env: NodeJS.ProcessEnv;
		readonly region?: string | null;
		readonly unclaimed?: boolean;
	},
) {
	const bindle = await loadProjectManifest(projectDir);
	if (!bindle) return undefined;
	if (runtime.deployment.kind !== "cloud") return undefined;
	const adapter = selectPulumiEstateAdapter({
		store: runtime.store,
		env: options.env,
	});
	if (!adapter?.assertDeployable) return undefined;
	await runtime.registry.refresh?.();
	const deploymentId = deploymentIdFor(projectDir);
	const planned = await createYardClient(runtime).preview(bindle, {
		deploymentId,
		session:
			(options.unclaimed ? null : await loadSession(projectDir)) ??
			createFixtureSession(),
		...(options.region ? { config: { region: options.region } } : undefined),
	});
	if (!planned.ok) return undefined;
	const provider = createCloudflareProvider();
	for (const resource of planned.resources) {
		if (resource.provider !== provider.id) continue;
		const program = realizePlannedResource(deploymentId, resource, provider);
		try {
			adapter.assertDeployable(program);
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			return {
				ok: false,
				status: "rejected",
				code: "HOBO_RESOURCE_NOT_DEPLOYABLE",
				message: `hobo up deployed nothing: ${error.message}`,
				data: { command: "up", deploymentId, resource: resource.name },
			};
		}
	}
	return undefined;
}
