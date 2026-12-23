import type { RunBuildOptions } from "@hobo/app-build";
import { componentizeHelloBindle } from "@hobo/runtime-componentize";

export const syntheticComponentize: NonNullable<
	RunBuildOptions["componentize"]
> = async (input) => {
	const { component } = await componentizeHelloBindle(input);
	return {
		component: { ...component, bytes: Buffer.from(component.bytes) },
	};
};
