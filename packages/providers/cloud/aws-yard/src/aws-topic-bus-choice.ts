import { types } from "node:util";
import type { BindleForAlchemy } from "@hobo/iac-alchemy";
import { AlchemyIacError } from "@hobo/iac-alchemy";
import { withAlchemyTargetSelection } from "@hobo/iac-alchemy/adapter-support";
import { DURABLE_TOPIC_REDUCER_LIMITS } from "@hobo/runtime-core/durable-topic-reducer";
import { awsDynamoDurableTopic } from "./aws-topic-mapper.js";

/* oxlint-disable anti-slop/no-runtime-typeof */
export function captureAwsTopicBusNames(
	resourceNames: readonly string[],
): readonly string[] {
	if (
		types.isProxy(resourceNames) ||
		!Array.isArray(resourceNames) ||
		resourceNames.length < 2 ||
		resourceNames.length > DURABLE_TOPIC_REDUCER_LIMITS.topics ||
		Reflect.ownKeys(resourceNames).length !== resourceNames.length + 1
	)
		throw new AlchemyIacError(
			"BINDLE_GRAPH_UNSUPPORTED",
			"A bounded topic bus requires two or more named topics",
		);
	const names: string[] = [];
	for (let index = 0; index < resourceNames.length; index++) {
		const field = Object.getOwnPropertyDescriptor(resourceNames, String(index));
		if (
			!field ||
			!Object.hasOwn(field, "value") ||
			!field.enumerable ||
			typeof field.value !== "string" ||
			field.value.length === 0 ||
			field.value.length > 128 ||
			/[\p{Cc}\uD800-\uDFFF]/u.test(field.value) ||
			Buffer.byteLength(field.value) > 128
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"Invalid topic bus resource name",
			);
		names.push(field.value);
	}
	names.sort();
	if (new Set(names).size !== names.length)
		throw new AlchemyIacError(
			"BINDLE_GRAPH_UNSUPPORTED",
			"Duplicate topic bus resource name",
		);
	return Object.freeze(names);
}
/* oxlint-enable anti-slop/no-runtime-typeof */
export function awsDynamoDurableTopicBus(resourceNames: readonly string[]) {
	const names = captureAwsTopicBusNames(resourceNames);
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
	const names = captureAwsTopicBusNames(resourceNames);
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
