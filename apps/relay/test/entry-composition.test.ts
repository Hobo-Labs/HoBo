import { createServer } from "node:http";
import type { JsonValue } from "@bufbuild/protobuf";
import { type MessageMetadata, QueueClient } from "@vercel/queue";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { z } from "zod";
import * as runtimeConfig from "../platform/relay-runtime-config.js";
import * as composition from "../platform/stateless-composition.js";
import { http, registerQueueConsumer, retryQueueWakeup } from "../src/entry.js";
import * as forwarding from "../src/queue-forwarding.js";
import { QueueHandoffError } from "../src/queue-forwarding.js";
import type { RelayQueueSend } from "../src/relay-queue.js";
import { createRelayTenantPlan } from "../src/tenant-plan.js";

let refreshFailed: ((error: Error) => void) | undefined;
type PlanEntries = Partial<
	Record<"HOBO_CI_PLAN_ORIGIN" | "HOBO_CI_PLAN_TOKEN", string>
>;
type ConfigStub = { reads: number; plan: PlanEntries };
const config: ConfigStub = { reads: 0, plan: {} };
vi.spyOn(runtimeConfig, "relayConfigSourceFromEnv").mockImplementation(() => ({
	kind: "env",
	read: async () => {
		config.reads++;
		return {};
	},
}));
vi.spyOn(runtimeConfig, "createRelayRuntimeConfigLoader").mockImplementation(
	(options) => {
		refreshFailed = options.onRefreshFailed;
		return {
			load: vi.fn().mockImplementation(async () => {
				await options.source.read();
				return {
					HOBO_CI_PUBLIC_URL: "https://relay.example.test",
					CRON_SECRET: "cron-secret",
					...config.plan,
				};
			}),
			invalidate: () => undefined,
		};
	},
);

type ComposedRelay = {
	send: RelayQueueSend;
	configStaleSince: () => number | undefined;
};
const composed: ComposedRelay[] = [];
const relay = {
	fail: true,
	composed,
	attempts: 0,
	closed: [] as number[],
	answer: async (path: string) => `relay ${path}`,
	run: vi.fn(async () => undefined),
};
vi.spyOn(composition, "composeStatelessRelay").mockImplementation(
	vi
		.fn()
		.mockImplementation(async (options: composition.StatelessRelayOptions) => {
			const { composedFor } = createRelayTenantPlan({
				config: await options.config.load(),
				fetch,
				nowMs: Date.now,
				send: options.send,
			});
			relay.attempts += 1;
			if (relay.fail) throw new Error("cache binding refused");
			relay.composed.push({
				send: options.send,
				configStaleSince: () => options.configStaleSince?.(),
			});
			const number = relay.composed.length;
			return {
				origin: "https://relay.example.test",
				handle: async (request: Request) =>
					new Response(await relay.answer(new URL(request.url).pathname)),
				run: relay.run,
				composedFor,
				close: async () => {
					relay.closed.push(number);
				},
			};
		}),
);

const forwarded: Parameters<typeof forwarding.forwardQueueHandoff>[0][] = [];
vi.spyOn(forwarding, "forwardQueueHandoff").mockImplementation(
	async (options) => {
		forwarded.push(options);
	},
);

const server = createServer(http);
let base = "";
beforeAll(async () => {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	base = `http://127.0.0.1:${z.object({ port: z.number() }).parse(server.address()).port}`;
});
afterAll(async () => {
	await new Promise<void>((resolve, reject) =>
		server.close((error) => (error ? reject(error) : resolve())),
	);
});
const env = process.env.VERCEL_ENV;
afterEach(() => {
	if (env === undefined) delete process.env.VERCEL_ENV;
	else process.env.VERCEL_ENV = env;
});

const metadata: MessageMetadata = {
	messageId: "msg_1",
	deliveryCount: 2,
	createdAt: new Date(0),
	expiresAt: new Date(86_400_000),
	topicName: "hobo-ci-repair",
	consumerGroup: "relay",
	region: "iad1",
};

function callback(resend?: RelayQueueSend) {
	let registered:
		| ((message: JsonValue, metadata: MessageMetadata) => Promise<void>)
		| undefined;
	const client = new QueueClient({
		region: "iad1",
		token: "queue-test-token",
		deploymentId: "dpl_test",
	});
	registerQueueConsumer(
		{
			handleNodeCallback: (handler, options) => {
				registered = handler;
				return client.handleNodeCallback(handler, options);
			},
		},
		resend,
	);
	if (!registered) throw new Error("no callback registered");
	return registered;
}

async function quietly(body: () => Promise<void> | void) {
	const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
	try {
		await body();
	} finally {
		log.mockRestore();
	}
}

describe("the relay entry", () => {
	it("answers /healthz while the relay cannot start, and 503 elsewhere with the reason on /readyz", async () => {
		await quietly(async () => {
			expect((await fetch(`${base}/healthz`)).status).toBe(200);
			const ready = await fetch(`${base}/readyz`);
			expect(ready.status).toBe(503);
			expect(await ready.json()).toEqual({
				ready: false,
				started: false,
				state: "start-failed",
			});
			expect((await fetch(`${base}/ci/github/webhooks`)).status).toBe(503);
		});
	});

	it("retries the start on the next request, sharing one config loader", async () => {
		relay.fail = false;
		const reads = config.reads;
		const response = await fetch(`${base}/v1/anything`);
		expect(await response.text()).toBe("relay /v1/anything");
		expect(config.reads).toBe(reads + 1);
		const send = relay.composed[0]?.send;
		if (!send) throw new Error("the relay was not composed");
		await expect(
			send("hobo-ci-repair", null, { delaySeconds: 1 }),
		).rejects.toThrow();
	});

	it("marks the config stale when a refresh fails, until the next good read", async () => {
		const composed = relay.composed[0];
		await quietly(async () => {
			refreshFailed?.(new Error("config service down"));
			expect(composed?.configStaleSince()).toBeTypeOf("number");
			process.env.VERCEL_ENV = "production";
			await callback()(null, metadata);
			expect(composed?.configStaleSince()).toBeUndefined();
		});
	});

	it("runs a queue message here off production", async () => {
		process.env.VERCEL_ENV = "preview";
		relay.run.mockClear();
		await callback()(null, metadata);
		expect(relay.run).toHaveBeenCalledWith({ kind: "manual" });
	});

	it("hands a queue message to the production relay in production", async () => {
		process.env.VERCEL_ENV = "production";
		forwarded.length = 0;
		relay.run.mockClear();
		await callback()(null, metadata);
		expect(relay.run).not.toHaveBeenCalled();
		expect(forwarded).toEqual([
			{
				origin: "https://relay.example.test",
				secret: "cron-secret",
				body: null,
			},
		]);
	});

	it("composes again when the plan host's settings change, and only then", async () => {
		const ask = async () => {
			expect((await fetch(`${base}/v1/anything`)).status).toBe(200);
			return relay.composed.length;
		};
		const before = await ask();
		expect(await ask()).toBe(before);
		const token = "p".repeat(43);
		config.plan = {
			HOBO_CI_PLAN_ORIGIN: "https://plan.example.test",
			HOBO_CI_PLAN_TOKEN: token,
		};
		expect(await ask()).toBe(before + 1);
		expect(await ask()).toBe(before + 1);
		config.plan = { ...config.plan, HOBO_CI_PLAN_TOKEN: "q".repeat(43) };
		expect(await ask()).toBe(before + 2);
		config.plan = {};
		expect(await ask()).toBe(before + 3);
		expect(await ask()).toBe(before + 3);
	});

	it("keeps serving the old relay when its replacement cannot start, and asks again only after a minute", async () => {
		const ask = async () => (await fetch(`${base}/v1/anything`)).status;
		await ask();
		const { attempts } = relay;
		const composedBefore = relay.composed.length;
		const closedBefore = relay.closed.length;
		const start = Date.now();
		const now = vi.spyOn(Date, "now").mockReturnValue(start);
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
		config.plan = {
			HOBO_CI_PLAN_ORIGIN: "https://plan.example.test",
			HOBO_CI_PLAN_TOKEN: "r".repeat(43),
		};
		relay.fail = true;
		try {
			expect([await ask(), await ask(), await ask()]).toEqual([200, 200, 200]);
			expect(relay.attempts).toBe(attempts + 1);
			expect(log).toHaveBeenCalledWith(
				expect.stringContaining("hobo_ci_relay_replace_failed"),
			);
			expect(relay.closed).toHaveLength(closedBefore);
			relay.fail = false;
			now.mockReturnValue(start + 60_000);
			expect(await ask()).toBe(200);
			expect(relay.composed).toHaveLength(composedBefore + 1);
			expect(relay.closed).toEqual([
				...relay.closed.slice(0, closedBefore),
				composedBefore,
			]);
		} finally {
			relay.fail = false;
			now.mockRestore();
			log.mockRestore();
			config.plan = {};
		}
	});

	it("closes a replaced relay once, after its last request has finished", async () => {
		await fetch(`${base}/v1/anything`);
		const old = relay.composed.length;
		const { answer } = relay;
		const reached = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<string>();
		relay.answer = async (path) => {
			if (path !== "/v1/slow") return answer(path);
			reached.resolve();
			return finish.promise;
		};
		try {
			const slow = fetch(`${base}/v1/slow`);
			await reached.promise;
			config.plan = {
				HOBO_CI_PLAN_ORIGIN: "https://plan.example.test",
				HOBO_CI_PLAN_TOKEN: "s".repeat(43),
			};
			await Promise.all([
				fetch(`${base}/v1/anything`),
				fetch(`${base}/v1/anything`),
			]);
			expect(relay.composed).toHaveLength(old + 1);
			expect(relay.closed).not.toContain(old);
			finish.resolve("slow answer");
			expect(await (await slow).text()).toBe("slow answer");
			await vi.waitFor(() => expect(relay.closed).toContain(old));
			await fetch(`${base}/v1/anything`);
			expect(relay.closed.filter((number) => number === old)).toHaveLength(1);
			expect(relay.closed).not.toContain(old + 1);
		} finally {
			relay.answer = answer;
			config.plan = {};
		}
	});

	it("sends plan usage again before it expires, and keeps the old copy until that succeeds", async () => {
		process.env.VERCEL_ENV = "production";
		const usage = {
			kind: "plan-usage",
			tenantId: "hobo-labs",
			admissionKey: "ci:lease-1",
			run: "lease-1",
			resource: "vercel",
			completedAt: "2026-11-02T12:05:00.000Z",
			computeSeconds: 60,
			egressGb: 0,
			resend: 0,
		};
		const refused = new QueueHandoffError(503, 30);
		vi.mocked(forwarding.forwardQueueHandoff).mockRejectedValue(refused);
		const send = vi
			.fn<RelayQueueSend>()
			.mockRejectedValueOnce(new Error("queue unreachable"))
			.mockResolvedValue(undefined);
		try {
			await quietly(async () => {
				await expect(
					callback(send)(usage, { ...metadata, createdAt: new Date() }),
				).rejects.toBe(refused);
				expect(send).not.toHaveBeenCalled();
				await expect(callback(send)(usage, metadata)).rejects.toThrow(
					"queue unreachable",
				);
				await callback(send)(usage, metadata);
			});
			expect(send).toHaveBeenLastCalledWith(
				"hobo-ci-plan-usage",
				{ ...usage, resend: 1 },
				{
					idempotencyKey: "ci:lease-1:1",
					delaySeconds: 30,
					retentionSeconds: 604_800,
				},
			);
		} finally {
			vi.mocked(forwarding.forwardQueueHandoff).mockImplementation(
				async (options) => {
					forwarded.push(options);
				},
			);
		}
	});

	it("defers a refused handoff on the queue, naming only the status", async () => {
		await quietly(() => {
			const directive = retryQueueWakeup(
				new QueueHandoffError(503, 30),
				metadata,
			);
			expect(directive).toMatchObject({ afterSeconds: expect.any(Number) });
			expect(retryQueueWakeup(new Error("other"), metadata)).not.toEqual(
				expect.objectContaining({ afterSeconds: expect.anything() }),
			);
		});
	});
});
