import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { QueueClient } from "@vercel/queue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ProjectionError } from "../platform/bitwarden-runtime.js";
import * as runtime from "../platform/relay-runtime-config.js";
import { registerQueueConsumer, retryQueueWakeup } from "../src/entry.js";
import * as forwarding from "../src/queue-forwarding.js";
import {
	encodeRelayQueueMessage,
	parseRelayQueueMessage,
} from "../src/relay-queue.js";
import { relayEntries } from "./stateless-harness.js";

const origin = "https://hobo.example";
const secret = "x".repeat(43);

type QueueCall = { method: string; path: string; body: string };
const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const server of servers.splice(0))
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
});

type Receiver = (request: Request) => Promise<Response>;
async function consume(
	deliveryCount: number,
	register: (client: QueueClient) => Receiver,
) {
	const calls: QueueCall[] = [];
	const server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			calls.push({
				method: request.method ?? "",
				path: request.url ?? "",
				body: Buffer.concat(chunks).toString("utf8"),
			});
			response.writeHead(200, { "content-type": "application/json" }).end("{}");
		});
	});
	servers.push(server);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = z.object({ port: z.number() }).parse(server.address());
	const client = new QueueClient({
		region: "iad1",
		token: "queue-test-token",
		deploymentId: "dpl_test",
		resolveBaseUrl: () => new URL(`http://127.0.0.1:${port}`),
	});
	const callback = register(client);
	const response = await callback(
		new Request("https://hobo.example/api/queue", {
			method: "POST",
			headers: {
				"ce-type": "com.vercel.queue.v2beta",
				"ce-vqsqueuename": "hobo-ci",
				"ce-vqsconsumergroup": "api_queue",
				"ce-vqsmessageid": "message-1",
				"ce-vqsreceipthandle": "receipt-1",
				"ce-vqsdeliverycount": String(deliveryCount),
				"ce-vqscreatedat": new Date().toISOString(),
				"ce-vqsexpiresat": new Date(Date.now() + 3_600_000).toISOString(),
				"ce-vqsregion": "iad1",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				kind: "delivery",
				event: "workflow_job",
				deliveryId: "delivery-1",
				installationId: 1,
				repositoryId: 1,
				rawBody: "e30=",
				receivedAt: "2026-10-27T00:00:00Z",
			}),
		}),
	);
	return {
		status: response.status,
		calls,
	};
}

async function deliver(relay: () => Response, deliveryCount: number) {
	const forwarded = vi.fn(async () => relay());
	const result = await consume(deliveryCount, (client) =>
		client.handleCallback(
			async (message) => {
				await forwarding.forwardQueueHandoff({
					origin,
					secret,
					body: encodeRelayQueueMessage(
						parseRelayQueueMessage(z.json().parse(message)),
					),
					fetch: forwarded,
				});
			},
			{ retry: retryQueueWakeup },
		),
	);
	return { ...result, forwards: forwarded.mock.calls.length };
}

function productionConsumer(client: QueueClient) {
	let receive: Receiver | undefined;
	registerQueueConsumer({
		handleNodeCallback(handler, options) {
			receive = client.handleCallback(handler, options);
			return client.handleNodeCallback(handler, options);
		},
	});
	if (!receive) throw new Error("no consumer registered");
	return receive;
}

const lease = "/api/v3/topic/hobo-ci/consumer/api_queue/lease/receipt-1";

describe("queue consumer redelivery", () => {
	it("has the queue hold a wakeup for the relay's stated Retry-After instead of redelivering at once", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const held = await deliver(
			() =>
				new Response("private-response-body", {
					status: 503,
					headers: { "retry-after": "45" },
				}),
			1,
		);
		expect(held.forwards).toBe(1);
		expect(held.calls).toEqual([
			{
				method: "PATCH",
				path: lease,
				body: JSON.stringify({ visibilityTimeoutSeconds: 45 }),
			},
		]);
		expect(held.status).toBe(200);
		const line = String(log.mock.calls[0]?.[0]);
		expect(JSON.parse(line)).toMatchObject({
			event: "hobo_ci_queue_handoff_deferred",
			status: 503,
			afterSeconds: 45,
			deliveryCount: 1,
			error: "QueueHandoffError",
			message: "queue handoff failed: status 503, retry-after 45s",
		});
		expect(line).not.toContain(secret);
		expect(line).not.toContain("private-response-body");
	});

	it("backs off by delivery count when the relay keeps saying five seconds, capped at five minutes", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const relay = () =>
			new Response(null, { status: 503, headers: { "retry-after": "5" } });
		const waits: number[] = [];
		for (const deliveryCount of [1, 2, 4, 7, 40]) {
			const { calls } = await deliver(relay, deliveryCount);
			waits.push(
				z
					.object({ visibilityTimeoutSeconds: z.number() })
					.parse(JSON.parse(calls[0]?.body ?? "{}")).visibilityTimeoutSeconds,
			);
		}
		expect(waits).toEqual([5, 10, 40, 300, 300]);
	});

	it("fails fast on any other status: no reschedule, and the queue's default redelivery applies", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		for (const status of [403, 500]) {
			const failed = await deliver(
				() => new Response(null, { status, headers: { "retry-after": "45" } }),
				1,
			);
			expect(failed.forwards).toBe(1);
			expect(failed.calls.filter((call) => call.method === "PATCH")).toEqual(
				[],
			);
			expect(failed.status).toBe(500);
		}
	});

	it("acknowledges a wakeup the relay took", async () => {
		const taken = await deliver(() => new Response(null, { status: 204 }), 1);
		expect(taken.status).toBe(200);
		expect(taken.calls).toEqual([{ method: "DELETE", path: lease, body: "" }]);
	});

	it("holds the original lease through configuration failures and forwards once on recovery", async () => {
		vi.stubEnv("VERCEL_ENV", "production");
		vi.spyOn(console, "error").mockImplementation(() => {});
		const redelivery = vi.spyOn(forwarding, "redeliverRefusedWakeup");
		const forward = vi
			.spyOn(forwarding, "forwardQueueHandoff")
			.mockResolvedValue(undefined);
		const read = vi
			.fn<runtime.RelayConfigSource["read"]>()
			.mockResolvedValueOnce({})
			.mockRejectedValueOnce(new ProjectionError(true))
			.mockRejectedValueOnce(new ProjectionError(false))
			.mockRejectedValueOnce(new Error("unexpected failure"))
			.mockResolvedValueOnce(
				relayEntries(Date.now(), randomBytes(32).toString("base64url")),
			);
		vi.spyOn(runtime, "relayConfigSourceFromEnv")
			.mockImplementationOnce(() => {
				throw new runtime.RelayRuntimeConfigError(
					"private-configuration-detail",
				);
			})
			.mockReturnValue({ kind: "bitwarden-oidc", read });
		for (const [count, seconds, state] of [
			[1, 30, "not-configured"],
			[2, 30, "not-configured"],
			[4, 40, "config-service-denied"],
			[10, 300, "config-service-unavailable"],
		] as const) {
			const held = await consume(count, productionConsumer);
			expect(held).toEqual({
				status: 200,
				calls: [
					{
						method: "PATCH",
						path: lease,
						body: JSON.stringify({ visibilityTimeoutSeconds: seconds }),
					},
				],
			});
			expect(forward).not.toHaveBeenCalled();
			const failure = redelivery.mock.calls.at(-1)?.[0];
			expect(failure).toMatchObject({
				name: "QueueConfigDeferred",
				state,
				message: "queue configuration unavailable",
			});
			expect(failure).not.toHaveProperty("cause");
		}
		expect(await consume(11, productionConsumer)).toEqual({
			status: 500,
			calls: [],
		});
		expect(forward).not.toHaveBeenCalled();
		expect(await consume(12, productionConsumer)).toEqual({
			status: 200,
			calls: [{ method: "DELETE", path: lease, body: "" }],
		});
		expect(read).toHaveBeenCalledTimes(5);
		expect(forward).toHaveBeenCalledOnce();
		expect(forward).toHaveBeenCalledWith(
			expect.objectContaining({
				body: expect.objectContaining({ deliveryId: "delivery-1" }),
			}),
		);
	});

	it("registers the production consumer with that policy", () => {
		const real = new QueueClient({
			region: "iad1",
			token: "queue-test-token",
			deploymentId: "dpl_test",
		});
		const registered: Parameters<QueueClient["handleNodeCallback"]>[1][] = [];
		const consumer = registerQueueConsumer({
			handleNodeCallback: (handler, options) => {
				registered.push(options);
				return real.handleNodeCallback(handler, options);
			},
		});
		expect(registered).toEqual([{ retry: retryQueueWakeup }]);
		expect(consumer).toBeTypeOf("function");
	});
});
