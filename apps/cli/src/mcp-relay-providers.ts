import { relayServiceOf } from "@hobo-labs/platform-sdk/providers/vercel";
import { loadRelayYard } from "./ci-relay-yard.js";
import { isJsonString } from "./json.js";
import {
	currentProviderHost,
	type ProviderTarget,
	selectProviders,
} from "./mcp-provider-host.js";

export async function relayProviders(
	cwd: string,
	environment: string,
	overrides: Partial<ProviderTarget> = {},
) {
	if (!currentProviderHost()) return selectNative();
	const yard = await loadRelayYard(cwd);
	if (!yard || !relayServiceOf(yard)) return selectNative();
	const project = yard.properties.project;
	const repository = yard.properties.repository;
	if (
		!isJsonString(project) ||
		!isJsonString(repository) ||
		(overrides.project && project !== overrides.project) ||
		(overrides.repository && repository !== overrides.repository)
	)
		return {
			code: "HOBO_PROVIDER_TARGET_MISMATCH",
			message: "The requested target does not match the relay Yard.",
		};
	return selectProviders(cwd, {
		...overrides,
		provider: "vercel",
		project,
		repository,
		environment,
		operation: overrides.revisionId ? "deploy" : "check",
	});
}
function selectNative(): Awaited<ReturnType<typeof selectProviders>> {
	return {};
}
