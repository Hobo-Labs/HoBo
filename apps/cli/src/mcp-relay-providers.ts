import { relayServiceOf } from "@hobo-labs/platform-sdk/providers/vercel";
import { isJsonString } from "./json.js";
import {
	type ProviderTarget,
	providerHostFor,
	providerRequired,
	selectProviders,
} from "./mcp-provider-host.js";
import { loadRelayYard } from "./platform/ci-relay-yard.js";

export async function relayProviders(
	cwd: string,
	environment: string,
	overrides: Partial<ProviderTarget> = {},
) {
	if (!providerHostFor(cwd)) return selectNative();
	const yard = await loadRelayYard(cwd);
	if (!yard || !relayServiceOf(yard)) return selectNative();
	const project = yard.properties.project;
	const repository = yard.properties.repository;
	if (!isJsonString(project) || !isJsonString(repository))
		return {
			code: "HOBO_PROVIDER_TARGET_MISMATCH",
			message: "The relay Yard must identify its project and repository.",
		};
	const matchesYard =
		(overrides.project === undefined || project === overrides.project) &&
		(overrides.repository === undefined || repository === overrides.repository);
	return selectProviders(
		cwd,
		{
			...overrides,
			provider: "vercel",
			project,
			repository,
			environment,
			operation: overrides.revisionId ? "deploy" : "check",
		},
		{ matchesYard },
	);
}
function selectNative(): Awaited<ReturnType<typeof selectProviders>> {
	if (providerRequired())
		return {
			code: "HOBO_PROVIDER_UNAVAILABLE",
			message:
				"Independent relay connections require the approved project and Yard.",
		};
	return {};
}
