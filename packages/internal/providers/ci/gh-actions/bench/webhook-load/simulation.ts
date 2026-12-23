import { existsSync, statSync } from "node:fs";
import { create } from "@bufbuild/protobuf";
import { ConnectionSchema } from "@hobo/ci-core";
import { SqliteCiStore } from "@hobo/ci-core/sqlite";
import type { LoadClock } from "../../../../../../../test/setup/load/clock.js";
import {
	stageBounds,
	summarize,
} from "../../../../../../../test/setup/load/stages.js";
import { createHostedRelayRuntime } from "../../src/hosted-runtime.js";
import { createRelayHandler } from "../../src/http-handler.js";
import { drainWebhookInbox } from "../../src/inbox-drain.js";
import { githubCiProviders } from "../../src/provider-contracts.js";
import { signWebhookBody } from "../../src/webhook-signature.js";
import { config, SECRET } from "../../test/fixtures.js";
import {
	type Delivery,
	faultWindows,
	INSTALLATION_NAMES,
	INSTALLATIONS,
	planDeliveries,
	processingMs,
	type WebhookPlan,
} from "./workload.js";

interface DeliveryRecord {
	readonly delivery: Delivery;
	result: "accepted" | "duplicate" | "limited" | "unavailable";
	handlerMs: number;
	attempts: number;
	startedAt?: number;
	processedAt?: number;
}

function payload({ id, installation, event }: Delivery) {
	const {
		id: installationId,
		repositoryId,
		repository,
	} = INSTALLATIONS[installation];
	const run = Number(id.slice(9)) + 1;
	return Buffer.from(
		JSON.stringify({
			action: "completed",
			installation: { id: installationId },
			repository: { id: repositoryId, full_name: repository },
			[event]: { id: run, run_attempt: 1, head_sha: "a".repeat(40) },
		}),
	);
}

function describe(records: readonly DeliveryRecord[]) {
	const count = (result: DeliveryRecord["result"]) =>
		records.filter((record) => record.result === result).length;
	return {
		offered: records.length,
		accepted: count("accepted"),
		duplicate: count("duplicate"),
		limited: count("limited"),
		unavailable: count("unavailable"),
		processed: records.filter(({ processedAt }) => processedAt !== undefined)
			.length,
		inboxAgeMs: summarize(
			records.flatMap(({ delivery, startedAt }) =>
				startedAt === undefined ? [] : [startedAt - delivery.at],
			),
		),
		handlerMs: summarize(records.map(({ handlerMs }) => handlerMs)),
	};
}

function databaseBytes(database: string) {
	return ["", "-wal", "-shm"]
		.map((suffix) => database + suffix)
		.filter(existsSync)
		.reduce((sum, path) => sum + statSync(path).size, 0);
}

async function openStore(database: string, clock: LoadClock) {
	const store = new SqliteCiStore(database, {
		providers: githubCiProviders,
		now: () => clock.now(),
	});
	const configuration = config();
	const [connection] = configuration.connections;
	if (!connection) throw new Error("the fixture has no connection");
	configuration.connections = INSTALLATION_NAMES.map((name) =>
		create(ConnectionSchema, {
			...connection,
			repository: INSTALLATIONS[name].repository,
			repositoryId: INSTALLATIONS[name].repositoryId,
			installationId: INSTALLATIONS[name].id,
		}),
	);
	await store.configure(configuration, 0, new Date(clock.now()).toISOString());
	return store;
}

export async function simulateWebhookLoad(
	plan: WebhookPlan,
	clock: LoadClock,
	database: string,
) {
	const now = () => new Date(clock.now()).toISOString();
	const deliveries = planDeliveries(plan);
	const bounds = stageBounds(plan.stages);
	const faults = faultWindows(plan);
	const store = await openStore(database, clock);
	const epoch = clock.now();
	const records: DeliveryRecord[] = [];
	const accepted = new Map<string, DeliveryRecord>();
	const refused = new Set<string>();
	const stageEnds: { backlog: number; databaseBytes: number }[] = [];
	const tickGapMs: number[] = [];
	const outcomes = {
		processorCalls: 0,
		processedAfterRefusal: 0,
		processedTwice: 0,
		processorFailures: 0,
		providerRequests: 0,
	};
	let outstanding = 0;
	let peakRssBytes = process.memoryUsage.rss();
	let refusal: string | undefined;
	let draining: Promise<void> | undefined;
	let lastTick = clock.now();
	let failure: unknown;
	let ended = false;
	let end = () => {};
	const aborted = new Promise<void>((resolve) => {
		end = resolve;
	});
	const elapsed = () => clock.now() - epoch;
	const within = (name: "providerThrottled" | "storeDown") => {
		const window = faults?.[name];
		return window && elapsed() >= window.from && elapsed() < window.until;
	};

	const accept = store.acceptWebhook.bind(store);
	const claim = store.claimWebhook.bind(store);
	store.acceptWebhook = async (input) => {
		if (within("storeDown")) throw new Error("store unavailable");
		return accept(input);
	};
	store.claimWebhook = async (at, leaseMs) =>
		ended || within("storeDown") ? undefined : claim(at, leaseMs);
	async function unexpectedRequest(): Promise<Response> {
		outcomes.providerRequests++;
		throw new Error("webhook intake called the provider");
	}
	const runtime = createHostedRelayRuntime({
		store,
		github: { request: unexpectedRequest },
		identity: {
			async verify() {
				throw new Error("webhook intake asked for a runner identity");
			},
		},
		webhookSecret: SECRET,
		control: async () => undefined,
		now,
	});
	const handle = createRelayHandler({
		application: {
			...runtime,
			async ingestWebhook(input) {
				try {
					return await runtime.ingestWebhook(input);
				} catch (error) {
					refusal = error instanceof Error ? error.message : "unknown";
					throw error;
				}
			},
		},
		webhookSecret: SECRET,
		now,
	});

	async function receive(delivery: Delivery) {
		const body = payload(delivery);
		const request = new Request("https://relay.example/ci/github/webhooks", {
			method: "POST",
			headers: {
				"x-github-event": delivery.event,
				"x-github-delivery": delivery.id,
				"x-hub-signature-256": signWebhookBody(SECRET, body),
			},
			body,
		});
		refusal = undefined;
		const started = performance.now();
		const response = await handle(request);
		const handlerMs = performance.now() - started;
		const reply = await response.json();
		let result: DeliveryRecord["result"];
		if (response.status === 202 && reply.status === "accepted")
			result = "accepted";
		else if (response.status === 202 && reply.status === "duplicate")
			result = "duplicate";
		else if (refusal === "webhook admission limit reached") result = "limited";
		else if (refusal === "store unavailable") result = "unavailable";
		else throw new Error(`unexpected webhook reply ${response.status}`);
		const record = { delivery, result, handlerMs, attempts: 0 };
		records.push(record);
		if (result === "accepted") {
			accepted.set(delivery.id, record);
			refused.delete(delivery.id);
			outstanding++;
		} else if (result !== "duplicate") refused.add(delivery.id);
	}
	async function processWebhook(
		_body: Buffer,
		_event: string,
		deliveryId: string,
	) {
		outcomes.processorCalls++;
		if (refused.has(deliveryId)) outcomes.processedAfterRefusal++;
		const record = accepted.get(deliveryId);
		if (!record) throw new Error("the inbox returned an unknown delivery");
		record.attempts++;
		record.startedAt ??= elapsed();
		await Promise.race([
			aborted,
			new Promise<void>((resolve) =>
				clock.after(processingMs(plan, deliveryId), resolve),
			),
		]);
		if (within("providerThrottled")) {
			outcomes.processorFailures++;
			throw new Error("provider rate limited");
		}
		if (record.processedAt !== undefined) outcomes.processedTwice++;
		else outstanding--;
		record.processedAt = elapsed();
		return "ignored";
	}
	let next = 0;
	const due: Delivery[] = [];
	const horizon = bounds.at(-1)?.until ?? 0;
	let settled = false;
	function tick() {
		tickGapMs.push(clock.now() - lastTick);
		lastTick = clock.now();
		peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss());
		draining ??= drainWebhookInbox({
			store,
			processWebhook,
			now,
			maxDeliveries: plan.batch,
		})
			.then(() => undefined)
			.catch((error) => {
				failure ??= error;
			})
			.finally(() => {
				draining = undefined;
				settled =
					elapsed() >= horizon &&
					outstanding === 0 &&
					next >= deliveries.length &&
					due.length === 0;
				clock.wake();
			});
		if (!settled) clock.after(plan.tickMs, tick);
	}

	function schedule() {
		for (
			let delivery = deliveries[next];
			delivery && delivery.at <= elapsed();
			delivery = deliveries[++next]
		)
			due.push(delivery);
		const following = deliveries[next];
		if (following) clock.after(following.at - elapsed(), schedule);
		clock.wake();
	}
	try {
		for (const [stage, { until }] of bounds.entries())
			clock.after(until, () => {
				stageEnds[stage] = {
					backlog: outstanding,
					databaseBytes: databaseBytes(database),
				};
			});
		schedule();
		clock.after(plan.tickMs, tick);
		while (!settled || due.length > 0) {
			await clock.advance();
			for (const delivery of due.splice(0)) await receive(delivery);
			if (failure) throw failure;
		}
	} finally {
		ended = true;
		end();
		await draining;
		clock.dispose();
		store.close();
	}

	const drainedAt = Math.max(
		0,
		...records.map(({ processedAt = 0 }) => processedAt),
	);
	return {
		plan,
		outcome: {
			stages: plan.stages.map((stage, index) => {
				const from = bounds[index]?.from ?? 0;
				const until = bounds[index]?.until ?? 0;
				const summary = describe(
					records.filter(({ delivery }) => delivery.stage === index),
				);
				return {
					name: stage.name,
					seconds: stage.seconds,
					offeredPerSecond: summary.offered / stage.seconds,
					processedPerSecond:
						records.filter(
							({ processedAt }) =>
								processedAt !== undefined &&
								processedAt >= from &&
								processedAt < until,
						).length / stage.seconds,
					...summary,
					endBacklog: stageEnds[index]?.backlog ?? null,
				};
			}),
			installations: Object.fromEntries(
				INSTALLATION_NAMES.map((name) => [
					name,
					describe(
						records.filter(({ delivery }) => delivery.installation === name),
					),
				]),
			),
			...outcomes,
			unprocessed: outstanding,
			mostAttempts: Math.max(0, ...records.map(({ attempts }) => attempts)),
			drainedAfterLastStageMs: Math.max(0, drainedAt - horizon),
		},
		host: {
			node: process.version,
			peakRssBytes,
			databaseBytes: stageEnds.at(-1)?.databaseBytes ?? null,
			tickGapMs: summarize(tickGapMs),
		},
	};
}
export type WebhookReport = Awaited<ReturnType<typeof simulateWebhookLoad>>;
