import type { HttpTransport } from "@hobo/core";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { describe, expect, it } from "vitest";
import { createR2ObjectClient } from "../src/index.js";
import {
	CREATE_LIFECYCLE,
	R2_ORIGIN_PACT,
	r2Origin,
	UPDATE_LIFECYCLE,
} from "./support/pact-r2-origin.js";

const accountId = "0123456789abcdef0123456789abcdef";

function clientOf(world: PactWorld) {
	const transport: HttpTransport = async (request) => {
		const url = new URL(request.url);
		expect(url.hostname).toBe(`${accountId}.r2.cloudflarestorage.com`);
		expect(request.headers.Authorization).toContain("/auto/s3/aws4_request");
		return world.transport(request);
	};
	return createR2ObjectClient({
		accountId,
		bucket: "hobo-ci-cache",
		transport,
		now: () => Date.parse("2026-01-01T00:00:00Z"),
		maxObjectBytes: 4096,
		resolveCredentials: async () => ({
			accessKeyId: "fixture",
			secretAccessKey: "secret",
		}),
	});
}

describe("R2 origin pact", () => {
	it("reads absent, creates with If-None-Match, refuses a second create and reads the object", async () => {
		const world = r2Origin(CREATE_LIFECYCLE);
		const client = clientOf(world);
		expect(await client.get("state/key")).toBeUndefined();
		expect(await client.put("state/key", "one", { kind: "absent" })).toEqual({
			applied: true,
			etag: '"version-1"',
		});
		expect(world.state()).toBe("created");
		expect(await client.put("state/key", "two", { kind: "absent" })).toEqual({
			applied: false,
		});
		expect(await client.get("state/key")).toEqual({
			body: "one",
			etag: '"version-1"',
		});
		expect(world.countCreates()).toBe(2);
	});

	it("updates with If-Match, refuses a stale ETag and reads the new version", async () => {
		const world = r2Origin(UPDATE_LIFECYCLE);
		const client = clientOf(world);
		expect(await client.get("state/key")).toEqual({
			body: "one",
			etag: '"version-1"',
		});
		expect(
			await client.put("state/key", "two", {
				kind: "match",
				etag: '"version-1"',
			}),
		).toEqual({ applied: true, etag: '"version-2"' });
		expect(
			await client.put("state/key", "stale", {
				kind: "match",
				etag: '"version-1"',
			}),
		).toEqual({ applied: false });
		expect(await client.get("state/key")).toEqual({
			body: "two",
			etag: '"version-2"',
		});
		expect(world.state()).toBe("updated");
	});

	it("reports a write without its recorded condition as a fidelity violation", async () => {
		const world = pactBackedTransport(R2_ORIGIN_PACT);
		await clientOf(world)
			.put("state/key", "one", { kind: "match", etag: '"version-9"' })
			.catch(() => undefined);
		expect(
			world.fidelityViolations().map((violation) => violation.kind),
		).toEqual(["header-mismatch"]);
	});
});
