import type { ResourceLike } from "alchemy/Resource";
import { describe, expect, it } from "vitest";
import { bindle } from "../../../bindles/core/src/bindle.js";
import { sessionReplay } from "../../../bindles/core/src/session-replay.js";
import { awsBindingEnvironment } from "../src/aws-binding-environment.js";
import { captureAwsHttpGraph } from "../src/aws-http-graph.js";
import { withAwsDynamoDurableTopic } from "../src/aws-topic-mapper.js";

describe("AWS topic application graph", () => {
	it("records only the declared publisher and binds its exact DynamoDB table", () => {
		const definition = bindle("shop", (b) => {
			const events = b.topic().allow("publish");
			return {
				events,
				web: b
					.web(() => () => new Response("ok"))
					.with(sessionReplay({ enabled: false }))
					.dependsOn(events),
			};
		});
		const selected = withAwsDynamoDurableTopic(definition, { events: true });
		const graph = captureAwsHttpGraph(selected, "web");
		expect(graph.bindings).toEqual([
			{
				name: "events",
				kind: "topic",
				environment: "HOBO_RESOURCE_0",
				allow: ["publish"],
			},
		]);
		const table = {
			FQN: "events",
			Type: "AWS.DynamoDB.Table",
			tableArn: "mapped-table-arn",
		} as unknown as ResourceLike;
		expect(
			awsBindingEnvironment(graph, { dependencies: { events: table } }),
		).toEqual({ HOBO_RESOURCE_0: "mapped-table-arn" });
		expect(() =>
			awsBindingEnvironment(graph, {
				dependencies: {
					events: { ...table, FQN: "different" } as ResourceLike,
				},
			}),
		).toThrow("identity does not match");
		expect(() => captureAwsHttpGraph(definition, "web")).toThrow(
			"explicit runtime choice",
		);
	});
});
