import { collectUnique } from "@hobo/core/collect-unique";
import { DeploymentPlanError } from "@hobo/manifest-plan";

export function resourcesByName<Resource extends { readonly name: string }>(
	resources: Iterable<Resource>,
): ReadonlyMap<string, Resource> {
	const collected = collectUnique(
		resources,
		(resource) => resource.name,
		() => false,
	);
	if (collected.kind === "conflict")
		throw new DeploymentPlanError(
			"plan.resources",
			`duplicate resource name ${JSON.stringify(collected.error.key)}; deps and dependencyOrder address nodes by name, so a duplicate makes both ambiguous`,
		);
	return collected.entries;
}
