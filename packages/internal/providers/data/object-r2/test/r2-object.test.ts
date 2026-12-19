import type {
	HttpTransport,
	TransportRequest,
	TransportResponse,
} from "@hobo/core";
import type { PactWorld } from "@hobo/testing-core";
import { describe, expect, it } from "vitest";
import { createR2ObjectClient, R2ObjectError } from "../src/index.js";
import {
	CREATE_LIFECYCLE,
	r2Origin,
	UPDATE_LIFECYCLE,
} from "./support/pact-r2-origin.js";

const accountId = "0123456789abcdef0123456789abcdef";
const bucket = "hobo-ci-cache";
const timestamp = Date.parse("2026-01-01T00:00:00Z");

type Fault = (response: TransportResponse) => TransportResponse;

function fixture(worlds: readonly PactWorld[]) {
	const requests: TransportRequest[] = [];
	let world = 0;
	let fault: Fault | undefined;
	const transport: HttpTransport = async (request) => {
		requests.push(request);
		const current = worlds[world];
		if (!current) throw new Error("no origin world left");
		const response = await current.transport(request);
		const injected = fault;
		fault = undefined;
		return injected ? injected(response) : response;
	};
	const client = createR2ObjectClient({
		accountId,
		bucket,
		jurisdiction: "eu",
		transport,
		now: () => timestamp,
		maxObjectBytes: 4096,
		resolveCredentials: async () => ({
			accessKeyId: "fixture-access",
			secretAccessKey: "fixture-secret",
		}),
	});
	return {
		client,
		requests,
		nextWorld() {
			world++;
		},
		loseNextReply() {
			fault = () => {
				throw new Error("transport with sensitive text");
			};
		},
		weakenNextReply() {
			fault = (response) => ({
				...response,
				headers: { ...response.headers, etag: `W/${response.headers.etag}` },
			});
		},
	};
}

describe("R2 direct-origin conditional objects", () => {
	it("captures the account, limits and credential resolver against later mutation", async () => {
		const requests: TransportRequest[] = [];
		const world = r2Origin(CREATE_LIFECYCLE);
		const options = {
			accountId,
			bucket,
			now: () => timestamp,
			maxObjectBytes: 4096,
			resolveCredentials: async () => ({
				accessKeyId: "initial-access",
				secretAccessKey: "initial-secret",
			}),
			transport: async (request: TransportRequest) => {
				requests.push(request);
				return world.transport(request);
			},
		};
		const client = createR2ObjectClient(options);
		Object.assign(options, {
			bucket: "foreign-bucket",
			maxObjectBytes: 8_000_000,
			now: () => -1,
			resolveCredentials: async () => ({
				accessKeyId: "foreign-access",
				secretAccessKey: "foreign-secret",
			}),
		});
		expect(await client.get("state/key")).toBeUndefined();
		expect(requests[0]?.url).toContain(`/${bucket}/state/key`);
		expect(requests[0]?.headers.Authorization).toContain(
			"Credential=initial-access/",
		);
		expect(requests[0]?.maxResponseBytes).toBe(4096);
	});
	it("signs access to the exact account, jurisdiction and bucket with the required condition", async () => {
		const f = fixture([r2Origin(CREATE_LIFECYCLE), r2Origin(UPDATE_LIFECYCLE)]);
		const { client, requests } = f;
		expect(await client.get("state/key")).toBeUndefined();
		const first = await client.put("state/key", "one", { kind: "absent" });
		expect(first.applied).toBe(true);
		expect(await client.put("state/key", "two", { kind: "absent" })).toEqual({
			applied: false,
		});
		const old = await client.get("state/key");
		if (!old) throw new Error("missing created object");
		f.nextWorld();
		expect(
			(await client.put("state/key", "two", { kind: "match", etag: old.etag }))
				.applied,
		).toBe(true);
		expect(
			await client.put("state/key", "stale", { kind: "match", etag: old.etag }),
		).toEqual({ applied: false });
		expect(await client.get("state/key")).toMatchObject({ body: "two" });
		for (const request of requests) {
			expect(request.url).toBe(
				`https://${accountId}.eu.r2.cloudflarestorage.com/${bucket}/state/key`,
			);
			expect(request.headers.Authorization).toContain("/auto/s3/aws4_request");
			expect(JSON.stringify(request)).not.toContain("fixture-secret");
		}
	});

	it("does not report success or conflict when a write commits but its response is lost", async () => {
		const { client, loseNextReply } = fixture([r2Origin(CREATE_LIFECYCLE)]);
		loseNextReply();
		await expect(
			client.put("state/key", "one", { kind: "absent" }),
		).rejects.toMatchObject({ reason: "write-outcome-unknown" });
		expect(await client.get("state/key")).toMatchObject({ body: "one" });
		expect(await client.put("state/key", "two", { kind: "absent" })).toEqual({
			applied: false,
		});
	});

	it("reports an applied write as applied when the acknowledgment carries no strong ETag", async () => {
		const { client, weakenNextReply } = fixture([r2Origin(CREATE_LIFECYCLE)]);
		weakenNextReply();
		expect(await client.put("state/key", "one", { kind: "absent" })).toEqual({
			applied: true,
		});
		expect(await client.get("state/key")).toMatchObject({ body: "one" });
	});

	it("bounds object sizes and refuses malformed coordinates and non-conditional writes", async () => {
		const { client, requests } = fixture([r2Origin(CREATE_LIFECYCLE)]);
		await expect(client.get("../outside")).rejects.toMatchObject({
			reason: "invalid-object-key",
		});
		await expect(
			client.put("state/key", "x".repeat(4097), { kind: "absent" }),
		).rejects.toMatchObject({ reason: "object-too-large" });
		// Simulate an untyped caller at the public JavaScript boundary.
		await expect(
			client.put("state/key", "value", JSON.parse("null")),
		).rejects.toMatchObject({ reason: "condition-required" });
		expect(requests).toHaveLength(0);
		expect(() =>
			createR2ObjectClient({
				accountId: "evil.example",
				bucket,
				transport: async () => {
					throw new Error("must not send");
				},
				now: () => timestamp,
				maxObjectBytes: 4096,
				resolveCredentials: async () => ({
					accessKeyId: "a",
					secretAccessKey: "b",
				}),
			}),
		).toThrow(R2ObjectError);
	});
});
