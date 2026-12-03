import * as Credentials from "@alchemy.run/aws/Credentials";
import * as Endpoint from "@alchemy.run/aws/Endpoint";
import { createAtomicTopicPublishPort } from "@hobo/runtime/atomic-topic-publish-port";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { expect, it } from "vitest";
import { bindle } from "../../../bindles/core/src/bindle.js";
import { sessionReplay } from "../../../bindles/core/src/session-replay.js";
import { createAwsBindleApplication } from "../src/aws-http-runtime.js";
import { defineAwsHttpSource } from "../src/aws-http-source.js";
import {
	createAwsQueueAtomicStore,
	createAwsTopicAtomicStore,
} from "../src/aws-queue-atomic-store.js";
import { withAwsDynamoDurableTopic } from "../src/aws-topic-mapper.js";

it("accepts only the attested topic publisher for the exact mapped table", async () => {
	const definition = bindle("topic-app", (b) => {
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
	const layer = Layer.mergeAll(
		Endpoint.of("http://localhost:4566"),
		Credentials.fromCredentials(
			{
				accessKeyId: Redacted.make("local"),
				secretAccessKey: Redacted.make("local"),
			},
			"us-east-1",
		),
		FetchHttpClient.layer,
	);
	const options = {
		grant: {
			tableName: "events",
			accountId: "000000000000",
			partition: "aws",
			region: "us-east-1",
			resourceEpoch: `sha256:${"a".repeat(64)}`,
			grantEpoch: `sha256:${"b".repeat(64)}`,
			allow: ["get", "set"] as const,
		},
		verify: () => true,
		layer,
	};
	const makePort = (store = createAwsTopicAtomicStore(options)) =>
		createAtomicTopicPublishPort({
			store,
			scope: { tenant: "tenant", instance: "app" },
			topic: "orders",
			semanticDigest: `sha256:${"c".repeat(64)}`,
			now: () => 1_000,
			authorize: () => true,
		});
	const port = makePort();
	const arn = "arn:aws:dynamodb:us-east-1:000000000000:table/events";
	const source = (
		physicalName: string,
		value: typeof port,
		verifyBinding = () => true,
	) =>
		defineAwsHttpSource({
			bindle: selected,
			applicationName: "web",
			environment: { HOBO_RESOURCE_0: physicalName },
			resolveStores: () => ({ events: value }),
			verifyBinding,
		});
	const request = () => new Request("https://app.test");
	expect((await source(arn, port).fetch(request())).status).toBe(200);
	for (const wrong of [
		"other",
		"arn:aws:dynamodb:us-east-1:111111111111:table/events",
		"arn:aws:dynamodb:us-west-2:000000000000:table/events",
	])
		expect((await source(wrong, port).fetch(request())).status).toBe(503);
	expect((await source(arn, { ...port }).fetch(request())).status).toBe(503);
	expect((await source(arn, new Proxy(port, {})).fetch(request())).status).toBe(
		503,
	);
	expect(
		(
			await source(arn, makePort(createAwsQueueAtomicStore(options))).fetch(
				request(),
			)
		).status,
	).toBe(503);
	expect((await source(arn, port, () => false).fetch(request())).status).toBe(
		503,
	);
	expect(() =>
		createAwsBindleApplication({
			bindle: selected,
			applicationName: "web",
			stores: { events: port },
			verifyBinding: (claim) =>
				claim.kind === "topic" && claim.topic === "wrong",
		}),
	).toThrow("not authorized");
});
