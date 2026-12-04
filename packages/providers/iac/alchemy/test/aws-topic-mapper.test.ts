import { Table } from "@alchemy.run/aws/DynamoDB";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import {
	awsDynamoDurableTopic,
	awsDynamoDurableTopicMappers,
	withAwsDynamoDurableTopic,
} from "../src/aws-topic-mapper.js";
import {
	type AlchemyBindleMapping,
	describeAlchemyPrimitiveSupport,
	mapBindleToAlchemy,
} from "../src/bindle.js";

const requirements = {
	assessRequirements: () => ({ status: "supported" as const }),
};

describe("explicit DynamoDB durable topic choice", () => {
	it("maps an unbound topic to a bounded table and reports unimplemented bindings", async () => {
		const original = bindle("topic-app", (b) => ({ events: b.topic() }));
		const selected = withAwsDynamoDurableTopic(original, { events: true });
		expect(original.resources.events?.annotations).toEqual([]);
		expect(selected.resources.events?.annotations).toEqual([
			awsDynamoDurableTopic(),
		]);
		expect(awsDynamoDurableTopic().config.maxSnapshotBytes).toBe(262_144);
		const mappers = awsDynamoDurableTopicMappers();
		expect(
			describeAlchemyPrimitiveSupport(
				[{ factory: "topic", allowVerbs: ["publish", "subscribe"] }],
				mappers,
			)[0],
		).toMatchObject({
			resourceTypes: [Table.Type],
			supportedOperations: [],
			unsupportedOperations: ["publish", "subscribe"],
			bindsEntrypoint: false,
		});
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(selected, mappers, requirements).pipe(
				Effect.provideService(StackContext, {
					name: "Topics",
					stage: "test",
					resources: {},
					bindings: {},
					actions: {},
				}),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		expect(mapped.primary.events?.Type).toBe(Table.Type);
		expect(mapped.primary.events?.Props).toMatchObject({
			partitionKey: "pk",
			billingMode: "PAY_PER_REQUEST",
		});
		expect(() => mapBindleToAlchemy(original, mappers, requirements)).toThrow(
			"DynamoDB topic requires",
		);
		expect(() =>
			withAwsDynamoDurableTopic(original, { missing: true }),
		).toThrow("unknown resource");
	});
});
