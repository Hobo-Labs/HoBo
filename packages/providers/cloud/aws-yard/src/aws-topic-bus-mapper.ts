import type { Providers } from "@alchemy.run/aws";
import * as Effect from "effect/Effect";
import { captureAwsTopicBusNames } from "./aws-topic-bus-choice.js";
import { awsDynamoDurableTopicMappers } from "./aws-topic-mapper.js";

export {
	awsDynamoDurableTopicBus,
	withAwsDynamoDurableTopicBus,
} from "./aws-topic-bus-choice.js";

import type { AlchemyPrimitiveMapper } from "@hobo/iac-alchemy";
import { AlchemyIacError } from "@hobo/iac-alchemy";

export function awsDynamoDurableTopicBusMappers<Entrypoint, Requirements>(
	resourceNames: readonly string[],
	base = awsDynamoDurableTopicMappers<Entrypoint, Requirements>(),
) {
	const names = captureAwsTopicBusNames(resourceNames);
	const owner = names[0];
	if (owner === undefined)
		throw new AlchemyIacError(
			"BINDLE_GRAPH_UNSUPPORTED",
			"Missing topic bus owner",
		);
	const topic: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> = {
		...base.topic,
		operations: ["publish", "subscribe"],
		annotations: ["aws:dynamodb-durable-topic-bus"],
		limitations: [
			"All selected topics share one bounded DynamoDB journal; subscription grants are checked for each operation.",
			"The host must fence the shared table, authorize the complete bus and reconcile unknown operations.",
			"Supplied pricing must cover the shared table and requests; individual topic calls do not perform budget admission.",
		],
		validate(input) {
			if (Object.keys(input.dependencyDeclarations).length !== 0)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"Topic bus dependencies are not bound",
				);
			const annotations = input.declaration.annotations;
			const annotation = annotations[0];
			const fields: Partial<Record<string, PropertyDescriptor>> =
				annotation === undefined
					? {}
					: Object.getOwnPropertyDescriptors(annotation.config);
			if (
				annotations.length !== 1 ||
				annotation?.provider !== "aws" ||
				annotation.option !== "dynamodb-durable-topic-bus" ||
				Object.keys(fields).length !== 4 ||
				fields.runtime?.value !== "node-js" ||
				fields.consistency?.value !== "strong" ||
				fields.maxSnapshotBytes?.value !== 262_144 ||
				JSON.stringify(fields.topics?.value) !== JSON.stringify(names)
			)
				throw new AlchemyIacError(
					"PRIMITIVE_UNSUPPORTED",
					"Topic bus requires the exact explicit shared runtime choice",
				);
		},
		validateGraph(graph) {
			base.topic.validateGraph?.(graph);
			const declared = Object.entries(graph.nodes)
				.filter(([, node]) => node.declaration.kind === "topic")
				.map(([name]) => name)
				.sort();
			if (
				declared.length !== names.length ||
				declared.some((name, index) => name !== names[index])
			)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"Topic bus names must match all declared topics",
				);
		},
		build(input) {
			if (input.declaration.name === owner) return base.topic.build(input);
			const prior = input.priorPrimitives?.[owner];
			if (prior?.Type !== "AWS.DynamoDB.Table" || prior.FQN !== owner)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"Topic bus owner table is missing",
				);
			return Effect.succeed({
				primary: prior,
				resources: [],
				sharedPrimitive: owner,
				boundDependencies: [],
			});
		},
	};
	return Object.freeze({ ...base, topic });
}
