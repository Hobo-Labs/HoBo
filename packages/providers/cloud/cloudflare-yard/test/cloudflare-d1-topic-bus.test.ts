import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { durableMessagingOperation } from "@hobo/core";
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
	cloudflareD1TopicBusesMapper,
	cloudflareD1TopicBusMapper,
	withCloudflareD1TopicBus,
	withCloudflareD1TopicBuses,
} from "../src/cloudflare-d1-topic-bus.js";
import { createCloudflareD1TopicBusPort } from "../src/cloudflare-d1-topic-bus-runtime.js";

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

it("maps disjoint topic buses to separate D1 databases and isolates their journals", async () => {
	const app = bindle("shop", (b) => ({
		orders: b.topic().allow("publish", "subscribe"),
		dead: b.topic().allow("publish", "subscribe"),
		alerts: b.topic().allow("publish", "subscribe"),
		discard: b.topic().allow("publish", "subscribe"),
	}));
	const groups = [
		["orders", "dead"],
		["discard", "alerts"],
	] as const;
	const selected = withCloudflareD1TopicBuses(app, groups);
	const mapping = mapBindleToAlchemy(
		selected,
		{
			topic: cloudflareD1TopicBusesMapper([
				["alerts", "discard"],
				["dead", "orders"],
			]),
		},
		options,
	);
	const mapped = await Effect.runPromise(
		Effect.provideService(mapping, StackContext, {
			name: "shop",
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		}) as Effect.Effect<AlchemyBindleMapping>,
	);
	expect(mapped.resources).toHaveLength(2);
	expect(mapped.primary.orders).toBe(mapped.primary.dead);
	expect(mapped.primary.alerts).toBe(mapped.primary.discard);
	const namespaced = await Effect.runPromise(
		Effect.provideService(Namespace.push("prod", mapping), StackContext, {
			name: "shop",
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		}) as Effect.Effect<AlchemyBindleMapping>,
	);
	expect(namespaced.primary.orders).toBe(namespaced.primary.dead);
	expect(namespaced.primary.alerts).toBe(namespaced.primary.discard);
	expect(namespaced.primary.orders?.FQN).toBe("prod/dead");
	expect(namespaced.primary.alerts?.FQN).toBe("prod/alerts");
	const orders = mapped.primary.orders;
	const alerts = mapped.primary.alerts;
	if (!orders?.FQN || !alerts?.FQN)
		throw new Error("mapped topic databases missing");
	expect(orders.FQN).not.toBe(alerts.FQN);
	expect(orders).toMatchObject({
		Type: "Cloudflare.D1Database",
		Props: { readReplication: { mode: "disabled" } },
	});
	expect(alerts).toMatchObject({
		Type: "Cloudflare.D1Database",
		Props: { readReplication: { mode: "disabled" } },
	});
	const simulator = new Miniflare({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { ORDERS: orders.FQN, ALERTS: alerts.FQN },
	});
	try {
		const base = {
			busKey: "bus",
			scope: { tenant: "tenant", instance: "shop" },
			semanticDigest: `sha256:${"a".repeat(64)}`,
			now: () => 1000,
			authorize: () => true,
		};
		const first = createCloudflareD1TopicBusPort({
			...base,
			database: await simulator.getD1Database("ORDERS"),
			topic: "orders",
			additionalTopics: ["dead"],
		});
		const second = createCloudflareD1TopicBusPort({
			...base,
			database: await simulator.getD1Database("ALERTS"),
			topic: "alerts",
			additionalTopics: ["discard"],
		});
		const operation = (id: string) =>
			durableMessagingOperation(10_000, id.padStart(16, "0"));
		expect(
			await first.port.publish({
				operation: operation("1"),
				topic: "orders",
				message: {
					id: "one",
					subject: "created",
					payload: new Uint8Array([7]),
					attributes: [],
				},
			}),
		).toMatchObject({ status: "committed" });
		expect(await second.store.load()).toEqual({ status: "missing" });
		const before = await first.store.load();
		expect(
			await first.port.ensureSubscription({
				operation: operation("2"),
				subscription: {
					topic: "orders",
					consumerGroup: "workers",
					deadLetterTopic: "discard",
					maxDeliveryAttempts: 1,
					startAt: "earliest",
				},
			}),
		).toMatchObject({ status: "unknown" });
		expect(await first.store.load()).toEqual(before);
		expect(
			await second.port.publish({
				operation: operation("3"),
				topic: "alerts",
				message: {
					id: "two",
					subject: "notice",
					payload: new Uint8Array([8]),
					attributes: [],
				},
			}),
		).toMatchObject({ status: "committed" });
		expect(await first.store.load()).toEqual(before);
	} finally {
		await simulator.dispose();
	}
}, 120_000);

it("rejects overlapping, incomplete and malformed topic bus partitions", () => {
	const app = bindle("shop", (b) => ({
		orders: b.topic(),
		dead: b.topic(),
		alerts: b.topic(),
		discard: b.topic(),
	}));
	expect(() =>
		cloudflareD1TopicBusesMapper([
			["orders", "dead"],
			["orders", "alerts"],
		]),
	).toThrow("must not overlap");
	expect(() => withCloudflareD1TopicBuses(app, [])).toThrow(
		"bounded, nonempty",
	);
	expect(() => cloudflareD1TopicBusesMapper([["orders"]])).toThrow(
		"two or more",
	);
	const sparse: (readonly string[])[] = [];
	sparse.length = 1;
	expect(() => cloudflareD1TopicBusesMapper(sparse)).toThrow(
		"bounded, nonempty",
	);
	const selected = withCloudflareD1TopicBuses(app, [
		["orders", "dead"],
		["alerts", "discard"],
	]);
	expect(() =>
		mapBindleToAlchemy(
			selected,
			{ topic: cloudflareD1TopicBusesMapper([["orders", "dead"]]) },
			options,
		),
	).toThrow("must match all declared topics");
	expect(() =>
		mapBindleToAlchemy(
			selected,
			{
				topic: cloudflareD1TopicBusesMapper([
					["orders", "alerts"],
					["dead", "discard"],
				]),
			},
			options,
		),
	).toThrow("exact shared runtime choice");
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
