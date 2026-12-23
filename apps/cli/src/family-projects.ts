import {
	type LifecycleFamilyInput,
	type LifecycleFlags,
	type ProjectResolution,
	resolveFamilyProject,
} from "@hobo/commands";

export function familyProjectResolver(
	family: "ci" | "cd",
	bundled: string | undefined,
): (input: LifecycleFamilyInput, flags: LifecycleFlags) => ProjectResolution {
	return (input, flags) =>
		resolveFamilyProject({
			family,
			flags,
			cwd: input.flags.cwd,
			env: process.env,
			bundled,
		});
}
