import {
	ARTIFACT_REASON,
	createArtifactStore as createPort,
} from "@hobo/cd-core/artifacts";
import {
	bytesOf,
	context,
	MemoryEventStore,
	pinned,
	RecordingTelemetry,
	StaticCredentials,
	T0,
	TENANT,
} from "@hobo/cd-core/testing/artifacts";
import { describe, expect, it } from "vitest";
import {
	artifactStoreTests,
	collect,
	type Harness,
	META,
	rejection,
} from "../../../../cd/core/test/artifacts/backend-suite.js";
import { createS3ArtifactStore as createArtifactStore } from "../src/index.js";
import { FakeS3 } from "./fake-s3.js";

const SECRET_KEY = "s3cr3t-AKIA-never-logged-0123456789";
function s3Harness(): Harness & { s3: FakeS3; credentials: StaticCredentials } {
	const s3 = new FakeS3(
		"https://objects.example.test",
		"hobo-artifacts",
		"AKIDEXAMPLE",
	);
	const credentials = new StaticCredentials({
		accessKeyId: "AKIDEXAMPLE",
		secretAccessKey: SECRET_KEY,
		sessionToken: "session-token-never-logged",
	});
	const events = new MemoryEventStore();
	const telemetry = new RecordingTelemetry();
	const store = createArtifactStore(
		{
			backend: "s3-compatible",
			endpoint: s3.endpoint,
			bucket: s3.bucket,
			region: "us-east-1",
			credentialRef: "vault://cd/artifacts",
			credentials,
			http: s3.http,
		},
		{ store: events, tenant: TENANT, now: () => T0, telemetry },
	);
	return {
		s3,
		credentials,
		store,
		events,
		telemetry,
		corrupt: (digest) => {
			const object = s3.objects.get(`blobs/sha256/${digest.slice(7)}`);
			if (object)
				object.body = Buffer.from("tampered at rest").toString("base64");
		},
	};
}

artifactStoreTests("s3-compatible", s3Harness);
describe("s3-compatible backend", () => {
	it("creates conditionally and treats a lost race as the existing blob", async () => {
		const h = s3Harness();
		const ref = await h.store.put(bytesOf("racy"), META, context());
		const put = h.s3.requests.find((request) => request.method === "PUT");
		expect(put?.headers["if-none-match"]).toBe("*");
		expect(put?.headers["x-amz-meta-hobo-encoding"]).toBe("base64");
		expect(put?.headers.host).toBeUndefined();
		const again = await h.store.put(bytesOf("racy"), META, context());
		expect(again.digest).toBe(ref.digest);
		expect(
			h.s3.requests.filter((request) => request.method === "PUT"),
		).toHaveLength(2);
	});

	it("resolves credentials per call and scopes them to the bucket", async () => {
		const h = s3Harness();
		const ref = await h.store.put(bytesOf("scoped"), META, context());
		await h.store.get(pinned(ref.digest));
		expect(h.credentials.calls.length).toBe(h.s3.requests.length);
		expect(
			new Set(h.credentials.calls.map((call) => `${call.ref} ${call.scope}`)),
		).toEqual(
			new Set(["vault://cd/artifacts artifact-store:s3:hobo-artifacts"]),
		);
	});

	it("No credential appears in an event or error", async () => {
		const h = s3Harness();
		const ref = await h.store.put(bytesOf("audited"), META, context());
		await h.store.delete(pinned(ref.digest), "operator cleanup", context());
		h.s3.failNext = {
			when: (request) => request.method === "PUT",
			status: 403,
		};
		const refused = await rejection(
			h.store.put(bytesOf("refused"), META, context()),
		);
		h.s3.throwNext = { when: () => true };
		const unknown = await rejection(h.store.get(pinned(ref.digest)));
		const recorded = JSON.stringify([h.events.allEvents(), h.telemetry.points]);
		const errors = JSON.stringify([
			refused.message,
			refused.remediation,
			unknown.message,
			unknown.remediation,
		]);
		for (const secret of [SECRET_KEY, "session-token-never-logged"]) {
			expect(recorded).not.toContain(secret);
			expect(errors).not.toContain(secret);
		}
		expect(refused.code).toBe(ARTIFACT_REASON.backendRejected);
		expect(unknown.code).toBe(ARTIFACT_REASON.backendUnavailable);
	});

	it("uploads above the multipart threshold in parts and exposes the object only on completion", async () => {
		const s3 = new FakeS3(
			"https://objects.example.test",
			"hobo-artifacts",
			"AKIDEXAMPLE",
		);
		const events = new MemoryEventStore();
		const { createS3Backend } = await import("../src/backend.js");
		const backend = createS3Backend(
			{
				backend: "s3-compatible",
				endpoint: s3.endpoint,
				bucket: s3.bucket,
				region: "us-east-1",
				credentialRef: "vault://cd/artifacts",
				credentials: new StaticCredentials({
					accessKeyId: "AKIDEXAMPLE",
					secretAccessKey: SECRET_KEY,
				}),
				http: s3.http,
			},
			() => T0,
			{ multipartThresholdBytes: 16, partSizeChars: 8, maxBlobBytes: 1024 },
		);
		const store = createPort(
			{ backend: "provider", driver: backend },
			{
				store: events,
				tenant: TENANT,
				now: () => T0,
			},
		);
		const bytes = bytesOf("a payload larger than sixteen bytes");
		const ref = await store.put(bytes, META, context());
		const parts = s3.requests.filter((request) =>
			request.url.includes("partNumber="),
		);
		expect(parts.length).toBeGreaterThan(1);
		expect(
			s3.requests.some(
				(request) =>
					request.method === "POST" && request.url.endsWith("?uploads="),
			),
		).toBe(true);
		const complete = s3.requests.find(
			(request) =>
				request.method === "POST" && request.url.includes("uploadId="),
		);
		expect(complete?.headers["if-none-match"]).toBe("*");
		expect(await store.get(pinned(ref.digest))).toEqual(bytes);

		s3.failNext = {
			when: (request) => request.url.includes("partNumber=2"),
			status: 500,
		};
		const error = await rejection(
			store.put(bytesOf("another payload over sixteen bytes"), META, context()),
		);
		expect(error.code).toBe(ARTIFACT_REASON.backendUnavailable);
		expect(s3.uploads.size).toBe(0);
		expect(s3.visibleKeys()).toEqual([`blobs/sha256/${ref.digest.slice(7)}`]);
		expect(s3.requests.at(-1)?.method).toBe("DELETE");
	});

	it("multipart starts above 64 MiB and the backend caps blobs at 256 MiB", async () => {
		const {
			ARTIFACT_MULTIPART_THRESHOLD_BYTES,
			ARTIFACT_S3_MAX_BLOB_BYTES,
			createS3Backend,
		} = await import("../src/backend.js");
		expect(ARTIFACT_MULTIPART_THRESHOLD_BYTES).toBe(64 * 1024 * 1024);
		const s3 = new FakeS3(
			"https://objects.example.test",
			"hobo-artifacts",
			"AKIDEXAMPLE",
		);
		const backend = createS3Backend(
			{
				backend: "s3-compatible",
				endpoint: s3.endpoint,
				bucket: s3.bucket,
				region: "us-east-1",
				credentialRef: "vault://cd/artifacts",
				credentials: new StaticCredentials({
					accessKeyId: "AKIDEXAMPLE",
					secretAccessKey: SECRET_KEY,
				}),
				http: s3.http,
			},
			() => T0,
			{
				multipartThresholdBytes: ARTIFACT_MULTIPART_THRESHOLD_BYTES,
				partSizeChars: 8,
				maxBlobBytes: 64,
			},
		);
		const store = createPort(
			{ backend: "provider", driver: backend },
			{
				store: new MemoryEventStore(),
				tenant: TENANT,
				now: () => T0,
			},
		);
		expect(
			(await rejection(store.put(new Uint8Array(65), META, context()))).code,
		).toBe(ARTIFACT_REASON.tooLarge);
		expect(ARTIFACT_S3_MAX_BLOB_BYTES).toBe(256 * 1024 * 1024);
	});

	it("lists every page of a truncated listing", async () => {
		const h = s3Harness();
		const digests: string[] = [];
		for (const text of ["one", "two", "three", "four", "five"])
			digests.push((await h.store.put(bytesOf(text), META, context())).digest);
		expect(await collect(h.store)).toEqual([...digests].sort());
	});

	it("refuses a plain-http endpoint or one carrying credentials, without echoing them", () => {
		const s3 = new FakeS3(
			"https://objects.example.test",
			"hobo-artifacts",
			"AKIDEXAMPLE",
		);
		const base = {
			backend: "s3-compatible" as const,
			bucket: "hobo-artifacts",
			region: "us-east-1",
			credentialRef: "vault://cd/artifacts",
			credentials: new StaticCredentials({}),
			http: s3.http,
		};
		const deps = {
			store: new MemoryEventStore(),
			tenant: TENANT,
			now: () => T0,
		};
		expect(() =>
			createArtifactStore(
				{ ...base, endpoint: "http://objects.example.test" },
				deps,
			),
		).toThrow(/https/);
		let message = "";
		try {
			createArtifactStore(
				{ ...base, endpoint: "https://user:hunter2@objects.example.test" },
				deps,
			);
		} catch (error) {
			message = error instanceof Error ? error.message : "";
		}
		expect(message).toContain(ARTIFACT_REASON.configInvalid);
		expect(message).not.toContain("hunter2");
	});

	it("reports an unresolvable credentialRef as a typed failure", async () => {
		const s3 = new FakeS3(
			"https://objects.example.test",
			"hobo-artifacts",
			"AKIDEXAMPLE",
		);
		const store = createArtifactStore(
			{
				backend: "s3-compatible",
				endpoint: s3.endpoint,
				bucket: "hobo-artifacts",
				region: "us-east-1",
				credentialRef: "vault://cd/missing",
				credentials: new StaticCredentials({}),
				http: s3.http,
			},
			{ store: new MemoryEventStore(), tenant: TENANT, now: () => T0 },
		);
		expect(
			(await rejection(store.has(pinned(`sha256:${"0".repeat(64)}`)))).code,
		).toBe(ARTIFACT_REASON.credentialUnavailable);
		expect(s3.requests).toEqual([]);
	});
});
