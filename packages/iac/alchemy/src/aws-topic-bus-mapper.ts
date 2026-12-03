import { types } from "node:util";
import type { Providers } from "@alchemy.run/aws";
import { DURABLE_TOPIC_REDUCER_LIMITS } from "@hobo/runtime/durable-topic-reducer";
import * as Effect from "effect/Effect";
import { awsDynamoDurableTopicMappers } from "./aws-topic-mapper.js";
import type { AlchemyPrimitiveMapper } from "./bindle.js";
import { AlchemyIacError } from "./plan.js";

/* oxlint-disable anti-slop/no-runtime-typeof */
export function awsDynamoDurableTopicBusMappers<Entrypoint, Requirements>(
	resourceNames: readonly string[],
	base = awsDynamoDurableTopicMappers<Entrypoint, Requirements>(),
) {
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
	const owner = names[0];
	if (owner === undefined)
		throw new AlchemyIacError(
			"BINDLE_GRAPH_UNSUPPORTED",
			"Missing topic bus owner",
		);
	const topic: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> = {
		...base.topic,
		limitations: [
			"All selected topics share one bounded DynamoDB journal; application subscription bindings are not implemented.",
			"The host must fence the shared table, authorize the complete bus and reconcile unknown operations.",
			"Supplied pricing must cover the shared table and requests; individual topic calls do not perform budget admission.",
		],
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

/* oxlint-enable anti-slop/no-runtime-typeof */
