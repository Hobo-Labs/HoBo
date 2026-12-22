import { cdProjectDir } from "@hobo/cd";
import { ciProjectDir } from "@hobo/ci";
import {
	type LifecycleFamilyInput,
	type LifecycleFlags,
	type ProjectResolution,
	resolveFamilyProject,
} from "@hobo/commands";

const BUNDLED_CI_PROJECT: string | undefined = ciProjectDir();
const BUNDLED_CD_PROJECT: string | undefined = cdProjectDir();

function resolve(
	family: "ci" | "cd",
	bundled: string | undefined,
	input: LifecycleFamilyInput,
	flags: LifecycleFlags,
): ProjectResolution {
	return resolveFamilyProject({
		family,
		flags,
		cwd: input.flags.cwd,
		env: process.env,
		bundled,
	});
}

export function resolveCiProject(
	input: LifecycleFamilyInput,
	flags: LifecycleFlags,
): ProjectResolution {
	return resolve("ci", BUNDLED_CI_PROJECT, input, flags);
}

export function resolveCdProject(
	input: LifecycleFamilyInput,
	flags: LifecycleFlags,
): ProjectResolution {
	return resolve("cd", BUNDLED_CD_PROJECT, input, flags);
}
