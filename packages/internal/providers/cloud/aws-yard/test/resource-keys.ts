import { compareKeyTuples, keyTuple } from "@hobo/core/order";

export function resourceKeys(
	resources: readonly { readonly FQN: string; readonly Type: string }[],
) {
	return resources
		.map(({ FQN, Type }) => keyTuple(FQN, Type))
		.sort(compareKeyTuples);
}
