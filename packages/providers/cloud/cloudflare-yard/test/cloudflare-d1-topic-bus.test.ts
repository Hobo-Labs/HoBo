import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import * as Bundle from "alchemy/Bundle/Bundle";
import * as Namespace from "alchemy/Namespace";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import {
	cloudflareD1TopicBusMapper,
	withCloudflareD1TopicBus,
} from "../src/cloudflare-d1-topic-bus.js";

const options = {
	assessRequirements: () => ({ status: "supported" as const }),
};

async function mappedBus() {
	const app = bindle("shop", (b) => ({
		orders: b.topic().allow("publish", "subscribe"),
		dead: b.topic().allow("publish", "subscribe"),
	}));
	const selected = withCloudflareD1TopicBus(app, ["orders", "dead"]);
	const mapping = mapBindleToAlchemy(
		selected,
		{ topic: cloudflareD1TopicBusMapper(["dead", "orders"]) },
		options,
	);
	return Effect.runPromise(
		Effect.provideService(mapping, StackContext, {
			name: "shop",
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		}) as Effect.Effect<AlchemyBindleMapping>,
	);
}

it("maps a bounded topic bus to one primary-read Alchemy D1 database", async () => {
	const mapped = await mappedBus();
	expect(mapped.resources).toHaveLength(1);
	expect(mapped.primary.orders).toBe(mapped.primary.dead);
	expect(mapped.primary.dead).toMatchObject({
		Type: "Cloudflare.D1Database",
		FQN: "dead",
		Props: { readReplication: { mode: "disabled" } },
	});
	expect(() => cloudflareD1TopicBusMapper(["orders", "orders"])).toThrow(
		"Duplicate",
	);
	const app = bindle("shop", (b) => ({
		orders: b.topic(),
		dead: b.topic(),
		other: b.topic(),
	}));
	const selected = withCloudflareD1TopicBus(app, ["orders", "dead", "other"]);
	expect(() =>
		mapBindleToAlchemy(
			selected,
			{ topic: cloudflareD1TopicBusMapper(["orders", "dead"]) },
			options,
		),
	).toThrow("must match all declared topics");
});

it("preserves shared topic identity inside an Alchemy namespace", async () => {
	const app = bindle("shop", (b) => ({ orders: b.topic(), dead: b.topic() }));
	const selected = withCloudflareD1TopicBus(app, ["orders", "dead"]);
	const program = mapBindleToAlchemy(
		selected,
		{ topic: cloudflareD1TopicBusMapper(["orders", "dead"]) },
		options,
	);
	const result = await Effect.runPromise(
		Effect.provideService(Namespace.push("prod", program), StackContext, {
			name: "shop",
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		}) as Effect.Effect<AlchemyBindleMapping>,
	);
	expect(result.primary.orders).toBe(result.primary.dead);
	expect(result.primary.dead?.FQN).toBe("prod/dead");
});

it("routes a durable topic and dead-letter topic through mapped D1 in workerd", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-d1-topic-bus-"));
	let simulator: Miniflare | undefined;
	try {
		const mapped = await mappedBus();
		const databaseId = mapped.primary.dead?.FQN;
		if (!databaseId) throw new Error("mapped D1 database missing");
		await Effect.runPromise(
			Bundle.build(
				{
					input: fileURLToPath(
						new URL(
							"./fixtures/cloudflare-d1-topic-bus-app.ts",
							import.meta.url,
						),
					),
					platform: "node",
					resolve: { conditionNames: [...Bundle.NODE_CONDITION_NAMES] },
					plugins: [],
				},
				{
					dir: directory,
					format: "esm",
					entryFileNames: "main.js",
					codeSplitting: false,
				},
			),
		);
		simulator = new Miniflare({
			compatibilityDate: "2026-01-01",
			compatibilityFlags: ["nodejs_compat"],
			modules: true,
			script: await readFile(join(directory, "main.js"), "utf8"),
			d1Databases: { DB: databaseId },
		});
		const response = await simulator.dispatchFetch("http://test/");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			subscription: "committed",
			publish: "unknown",
			replay: "committed",
			nack: "committed",
			deadSubscription: "committed",
			received: "committed",
			bound: "committed",
			boundDead: "committed",
			denied: "unknown",
			deniedPreservedState: true,
			mismatchedTopicRejected: true,
			invalidVerifierRejected: true,
			revoked: "unknown",
			payload: [0, 255],
			source: "orders",
		});
	} finally {
		await simulator?.dispose();
		await rm(directory, { recursive: true, force: true });
	}
}, 120_000);
