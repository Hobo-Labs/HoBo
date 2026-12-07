import type { BindleForAlchemy } from "@hobo/iac-alchemy";
import {
	captureTopicBusNames,
	withAlchemyTargetSelection,
} from "@hobo/iac-alchemy/adapter-support";
import { awsDynamoDurableTopic } from "./aws-topic-mapper.js";

export function awsDynamoDurableTopicBus(resourceNames: readonly string[]) {
	const names = captureTopicBusNames(resourceNames);
	return Object.freeze({
		provider: "aws",
		option: "dynamodb-durable-topic-bus",
		config: Object.freeze({ ...awsDynamoDurableTopic().config, topics: names }),
	});
}
export function withAwsDynamoDurableTopicBus<Entrypoint, Requirements>(
	bindle: BindleForAlchemy<Entrypoint, Requirements>,
	resourceNames: readonly string[],
): BindleForAlchemy<Entrypoint, Requirements> {
	const names = captureTopicBusNames(resourceNames);
	const choices: Record<string, true> = Object.create(null);
	for (const name of names) choices[name] = true;
	return withAlchemyTargetSelection(
		bindle,
		Object.freeze(choices),
		"topic",
		"Topic bus",
		awsDynamoDurableTopicBus(names),
	);
}
