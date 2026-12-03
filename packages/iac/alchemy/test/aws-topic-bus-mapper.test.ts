import { Table } from "@alchemy.run/aws/DynamoDB";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { bindle } from "../../../bindles/core/src/bindle.js";
import { awsDynamoDurableTopicBusMappers } from "../src/aws-topic-bus-mapper.js";
import {
	awsDynamoDurableTopicMappers,
	withAwsDynamoDurableTopic,
} from "../src/aws-topic-mapper.js";
import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "../src/bindle.js";

const requirements = {
	assessRequirements: () => ({ status: "supported" as const }),
};
const stack = {
	name: "TopicBus",
	stage: "test",
	resources: {},
	bindings: {},
	actions: {},
};

describe("AWS shared topic bus mapping", () => {
	it("maps all declared topics to one Alchemy table and counts it once", async () => {
		const definition = bindle("shop", (b) => ({
			orders: b.topic().allow("publish"),
			dead: b.topic().allow("publish"),
		}));
		const selected = withAwsDynamoDurableTopic(definition, {
			orders: true,
			dead: true,
		});
		const mappers = awsDynamoDurableTopicBusMappers(["orders", "dead"]);
		const mapping = await Effect.runPromise(
			mapBindleToAlchemy(selected, mappers, requirements).pipe(
				Effect.provideService(StackContext, stack),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		expect(mapping.resources).toHaveLength(1);
		expect(mapping.primary.orders).toBe(mapping.primary.dead);
		expect(mapping.primary.dead?.Type).toBe(Table.Type);
		expect(mapping.primary.dead?.FQN).toBe("dead");
		expect(mapping.primary.dead?.Props).toMatchObject({
			partitionKey: "pk",
			billingMode: "PAY_PER_REQUEST",
		});
	});
	it("rejects missing, duplicate and undeclared bus members", () => {
		expect(() => awsDynamoDurableTopicBusMappers(["orders"])).toThrow(
			"two or more",
		);
		expect(() => awsDynamoDurableTopicBusMappers(["orders", "orders"])).toThrow(
			"Duplicate",
		);
		const definition = bindle("shop", (b) => ({
			orders: b.topic(),
			dead: b.topic(),
			other: b.topic(),
		}));
		const selected = withAwsDynamoDurableTopic(definition, {
			orders: true,
			dead: true,
			other: true,
		});
		expect(() =>
			mapBindleToAlchemy(
				selected,
				awsDynamoDurableTopicBusMappers(["orders", "dead"]),
				requirements,
			),
		).toThrow("must match all declared topics");
	});
	it("preserves validation from a composed topic mapper", () => {
		const definition = bindle("shop", (b) => ({
			orders: b.topic(),
			dead: b.topic(),
		}));
		const selected = withAwsDynamoDurableTopic(definition, {
			orders: true,
			dead: true,
		});
		const base = awsDynamoDurableTopicMappers();
		const guarded = {
			...base,
			topic: {
				...base.topic,
				validateGraph: () => {
					throw new Error("base validation");
				},
			},
		};
		expect(() =>
			mapBindleToAlchemy(
				selected,
				awsDynamoDurableTopicBusMappers(["orders", "dead"], guarded),
				requirements,
			),
		).toThrow("base validation");
	});
});
