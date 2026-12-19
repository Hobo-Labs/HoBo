import {
	ARTIFACT_REASON,
	createArtifactStore as createPort,
	sha256Digest,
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
import type { HttpTransport } from "@hobo/core";
import type { ChaosInjection } from "@hobo/testing-core";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
	artifactStoreTests,
	collect,
	type Harness,
	META,
	rejection,
} from "../../../../cd/core/test/artifacts/backend-suite.js";
import {
	createS3ArtifactStore as createArtifactStore,
	createS3SourceReader,
	type S3SourceDependencies,
} from "../src/index.js";
import {
	BLOB_TEXT,
	blobPath,
	STORE_SUITE_CREDENTIALS,
	type StoreReplay,
	storeReplays,
} from "./store-pact.js";

const SECRET_KEY = STORE_SUITE_CREDENTIALS.secretAccessKey;
const SESSION_TOKEN = STORE_SUITE_CREDENTIALS.sessionToken;
const ENDPOINT = "https://objects.example.test";
const BUCKET = "hobo-artifacts";
const replays = storeReplays();
afterEach(() => replays.assertHonoured());
afterAll(() => replays.assertEveryRequestSent());

function s3Config(http: HttpTransport) {
	return {
		backend: "s3-compatible" as const,
		endpoint: ENDPOINT,
		bucket: BUCKET,
		region: "us-east-1",
		credentialRef: "vault://cd/artifacts",
		credentials: new StaticCredentials(STORE_SUITE_CREDENTIALS),
		http,
	};
}

function s3Harness(
	faults: readonly ChaosInjection[] = [],
): Harness & { s3: StoreReplay } {
	const s3 = replays.open(faults);
	const events = new MemoryEventStore();
	const telemetry = new RecordingTelemetry();
	const store = createArtifactStore(s3Config(s3.chaos.transport), {
		store: events,
		tenant: TENANT,
		now: () => T0,
		telemetry,
	});
	return { s3, store, events, telemetry, corrupt: s3.tamper };
}

artifactStoreTests("s3-compatible", s3Harness);
describe("s3-compatible backend", () => {
	it("No credential appears in an event or error", async () => {
		const h = s3Harness([{ at: 3, fault: "network-error" }]);
		const ref = await h.store.put(bytesOf("audited"), META, context());
		await h.store.delete(pinned(ref.digest), "operator cleanup", context());
		const refused = await rejection(
			h.store.put(bytesOf("refused"), META, context()),
		);
		const unknown = await rejection(h.store.get(pinned(ref.digest)));
		const recorded = JSON.stringify([h.events.allEvents(), h.telemetry.points]);
		const errors = JSON.stringify([
			refused.message,
			refused.remediation,
			unknown.message,
			unknown.remediation,
		]);
		for (const secret of [SECRET_KEY, SESSION_TOKEN]) {
			expect(recorded).not.toContain(secret);
			expect(errors).not.toContain(secret);
		}
		expect(refused.code).toBe(ARTIFACT_REASON.backendRejected);
		expect(unknown.code).toBe(ARTIFACT_REASON.backendUnavailable);
	});

	it("aborts a multipart upload whose part fails and exposes nothing", async () => {
		const s3 = replays.open([{ at: 2, fault: "server-error" }]);
		const { createS3Backend } = await import("../src/backend.js");
		const backend = createS3Backend(s3Config(s3.chaos.transport), () => T0, {
			multipartThresholdBytes: 16,
			partSizeChars: 8,
			maxBlobBytes: 1024,
		});
		const store = createPort(
			{ backend: "provider", driver: backend },
			{ store: new MemoryEventStore(), tenant: TENANT, now: () => T0 },
		);
		const error = await rejection(
			store.put(bytesOf(BLOB_TEXT.large), META, context()),
		);
		expect(error.code).toBe(ARTIFACT_REASON.backendUnavailable);
		const large = blobPath("large");
		expect(
			s3.chaos.calls.map(
				(call) =>
					`${call.method} ${new URL(call.url).pathname}${new URL(call.url).search}`,
			),
		).toEqual([
			`POST ${large}?uploads=`,
			`PUT ${large}?partNumber=1&uploadId=upload%2B1%2Fx%3D`,
			`PUT ${large}?partNumber=2&uploadId=upload%2B1%2Fx%3D`,
			`DELETE ${large}?uploadId=upload%2B1%2Fx%3D`,
		]);
		expect(s3.world().state()).toBe("empty");
	});

	it("multipart starts above 64 MiB and the backend caps blobs at 256 MiB", async () => {
		const {
			ARTIFACT_MULTIPART_THRESHOLD_BYTES,
			ARTIFACT_S3_MAX_BLOB_BYTES,
			createS3Backend,
		} = await import("../src/backend.js");
		expect(ARTIFACT_MULTIPART_THRESHOLD_BYTES).toBe(64 * 1024 * 1024);
		const s3 = replays.open();
		const backend = createS3Backend(s3Config(s3.chaos.transport), () => T0, {
			multipartThresholdBytes: ARTIFACT_MULTIPART_THRESHOLD_BYTES,
			partSizeChars: 8,
			maxBlobBytes: 64,
		});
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
		expect(s3.chaos.calls).toEqual([]);
		expect(ARTIFACT_S3_MAX_BLOB_BYTES).toBe(256 * 1024 * 1024);
	});

	it("lists every page of a truncated listing", async () => {
		const h = s3Harness();
		const digests: string[] = [];
		for (const text of ["one", "two", "three", "four", "five"])
			digests.push((await h.store.put(bytesOf(text), META, context())).digest);
		expect(await collect(h.store)).toEqual([...digests].sort());
		expect(h.s3.chaos.calls.slice(5).map((call) => call.url)).toEqual([
			`${ENDPOINT}/${BUCKET}?list-type=2&prefix=blobs%2Fsha256%2F`,
			`${ENDPOINT}/${BUCKET}?list-type=2&prefix=blobs%2Fsha256%2F&continuation-token=page%2B2%2F%3D`,
			`${ENDPOINT}/${BUCKET}?list-type=2&prefix=blobs%2Fsha256%2F&continuation-token=page%2B3%2F%3D`,
		]);
	});

	it("refuses a plain-http endpoint or one carrying credentials, without echoing them", () => {
		const s3 = replays.open();
		const base = {
			backend: "s3-compatible" as const,
			bucket: BUCKET,
			region: "us-east-1",
			credentialRef: "vault://cd/artifacts",
			credentials: new StaticCredentials({}),
			http: s3.chaos.transport,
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
		expect(s3.chaos.calls).toEqual([]);
	});

	it("reports an unresolvable credentialRef as a typed failure", async () => {
		const s3 = replays.open();
		const store = createArtifactStore(
			{
				...s3Config(s3.chaos.transport),
				credentialRef: "vault://cd/missing",
				credentials: new StaticCredentials({}),
			},
			{ store: new MemoryEventStore(), tenant: TENANT, now: () => T0 },
		);
		expect(
			(await rejection(store.has(pinned(`sha256:${"0".repeat(64)}`)))).code,
		).toBe(ARTIFACT_REASON.credentialUnavailable);
		expect(s3.chaos.calls).toEqual([]);
	});
});

const external = {
	endpoint: "https://objects.example.test",
	bucket: "publisher-outputs",
	account: "111122223333",
	region: "us-east-1",
	prefix: "checkout/",
	credentialRef: "owner://PUBLISHER_READ",
};
const selected = { key: "checkout/app.bin", versionId: "old+/=" };
const binary = Uint8Array.of(0, 255, 128, 10);
const signal = new AbortController().signal;
function sourceHarness(
	respond: (request: Request) => Response,
	unversioned?: S3SourceDependencies["unversioned"],
) {
	const requests: Request[] = [];
	const credentials = new StaticCredentials({
		accessKeyId: "AKIDEXAMPLE",
		secretAccessKey: SECRET_KEY,
	});
	const deps: S3SourceDependencies = {
		credentials,
		now: () => T0,
		authorize: async (location) =>
			location.endpoint === external.endpoint &&
			location.account === external.account &&
			location.bucket === external.bucket &&
			location.prefix === external.prefix,
		fetch: async (url, init) => {
			const request = new Request(url, init);
			requests.push(request);
			return respond(request);
		},
	};
	return {
		reader: createS3SourceReader(
			external,
			unversioned ? { ...deps, unversioned } : deps,
		),
		deps,
		requests,
		credentials,
	};
}

describe("external S3 release inputs", () => {
	it("reads the pinned binary twice despite a different current version", async () => {
		const h = sourceHarness((request) => {
			const pinnedVersion =
				new URL(request.url).searchParams.get("versionId") ===
				selected.versionId;
			return new Response(pinnedVersion ? binary : "new head", {
				headers: {
					"x-amz-version-id": pinnedVersion ? selected.versionId : "current",
					"content-type": "application/octet-stream",
					etag: "opaque-multipart-123",
				},
			});
		});
		for (let attempt = 0; attempt < 2; attempt++) {
			expect(await h.reader.read(selected, signal)).toEqual({
				...selected,
				bytes: binary,
				digest: sha256Digest(binary),
				sizeBytes: 4,
				mediaType: "application/octet-stream",
			});
		}
		expect(h.credentials.calls).toHaveLength(2);
		expect(h.requests).toHaveLength(2);
		for (const request of h.requests) {
			expect(request.method).toBe("GET");
			expect(request.redirect).toBe("manual");
			expect(request.headers.get("authorization")).toContain(
				"x-amz-expected-bucket-owner",
			);
			expect(request.headers.get("x-amz-expected-bucket-owner")).toBe(
				external.account,
			);
		}
	});

	it("requires independently verified evidence and retained identical bytes for unversioned objects", async () => {
		const key = "checkout/index.json";
		const digest = sha256Digest(binary);
		const respond = () =>
			new Response(binary, {
				headers: { etag: digest, "x-amz-version-id": "null" },
			});
		const missing = sourceHarness(respond);
		await expect(
			missing.reader.read({ key, digest }, signal),
		).rejects.toMatchObject({ code: ARTIFACT_REASON.unverifiable });
		const retained: Uint8Array[] = [];
		const proof = {
			verifySignedDigest: async () => true,
			retain: async (item) => {
				retained.push(item.bytes);
				return sha256Digest(item.bytes);
			},
		} satisfies NonNullable<S3SourceDependencies["unversioned"]>;
		const invalid = sourceHarness(respond, {
			...proof,
			verifySignedDigest: async () => false,
		});
		await expect(
			invalid.reader.read({ key, digest }, signal),
		).rejects.toMatchObject({ code: ARTIFACT_REASON.unverifiable });
		const h = sourceHarness(respond, proof);
		await expect(h.reader.read({ key }, signal)).rejects.toMatchObject({
			code: ARTIFACT_REASON.unverifiable,
		});
		expect((await h.reader.read({ key, digest }, signal)).digest).toBe(digest);
		const changed = sourceHarness(
			() => new Response("changed", { headers: { etag: digest } }),
			proof,
		);
		await expect(
			changed.reader.read({ key, digest }, signal),
		).rejects.toMatchObject({ code: ARTIFACT_REASON.digestMismatch });
		expect(retained).toEqual([binary]);
		const lost = sourceHarness(respond, {
			...proof,
			retain: async () => sha256Digest(bytesOf("other")),
		});
		await expect(
			lost.reader.read({ key, digest }, signal),
		).rejects.toMatchObject({ code: ARTIFACT_REASON.digestMismatch });
	});

	it("denies path, account and endpoint substitutions before acquiring credentials", async () => {
		const h = sourceHarness(() => new Response("denied"));
		for (const key of [
			"checkout/../app",
			"checkout/./app",
			"/checkout/app",
			"checkout//app",
			"checkout2/app",
			"checkout/%2e%2e/app",
			"checkout/%252fescape",
			"checkout/a\\b",
			"checkout/a?acl",
		]) {
			await expect(
				h.reader.read({ ...selected, key }, signal),
			).rejects.toMatchObject({ code: ARTIFACT_REASON.coordinateInvalid });
		}
		for (const override of [
			{ account: "999999999999" },
			{ endpoint: "https://foreign.example" },
			{ bucket: "another-bucket" },
		]) {
			const reader = createS3SourceReader({ ...external, ...override }, h.deps);
			await expect(reader.read(selected, signal)).rejects.toMatchObject({
				code: ARTIFACT_REASON.backendRejected,
			});
		}
		const substituted = { ...selected, endpoint: "https://foreign.example" };
		await expect(h.reader.read(substituted, signal)).rejects.toMatchObject({
			code: ARTIFACT_REASON.coordinateInvalid,
		});
		expect(h.credentials.calls).toEqual([]);
		expect(h.requests).toEqual([]);
	});

	it("fails closed on truncated pages, repeated continuation tokens and out-of-prefix keys", async () => {
		for (const xml of [
			"<ListBucketResult><IsTruncated>false</IsTruncated>",
			"<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>loop</NextContinuationToken></ListBucketResult>",
			"<ListBucketResult><IsTruncated>false</IsTruncated><Key>other/secret</Key></ListBucketResult>",
		]) {
			const h = sourceHarness(() => new Response(xml));
			await expect(h.reader.keys(signal).next()).rejects.toMatchObject({
				name: "ArtifactStoreError",
			});
			expect(h.requests.length).toBeLessThanOrEqual(2);
		}
	});

	it("refuses denied, missing, redirected, partial or drifting versions without retrying at head", async () => {
		for (const [status, code] of [
			[403, ARTIFACT_REASON.backendRejected],
			[404, ARTIFACT_REASON.missing],
			[302, ARTIFACT_REASON.backendRejected],
			[206, ARTIFACT_REASON.backendRejected],
			[200, ARTIFACT_REASON.digestMismatch],
		] as const) {
			const h = sourceHarness(
				() =>
					new Response(SECRET_KEY, {
						status,
						headers: { "x-amz-version-id": "other" },
					}),
			);
			const error = await rejection(h.reader.read(selected, signal));
			expect(error.code).toBe(code);
			expect(error.message).not.toContain(SECRET_KEY);
			expect(h.requests).toHaveLength(1);
			expect(
				new URL(h.requests[0]?.url ?? "").searchParams.get("versionId"),
			).toBe(selected.versionId);
		}
	});

	it("cancels an in-flight stream and never accepts partial or oversized bytes", async () => {
		const controller = new AbortController();
		let cancelled = false;
		const headers = { "x-amz-version-id": selected.versionId };
		const h = sourceHarness(
			() =>
				new Response(
					new ReadableStream({
						pull(stream) {
							stream.enqueue(binary);
							controller.abort();
						},
						cancel() {
							cancelled = true;
						},
					}),
					{ headers },
				),
		);
		await expect(
			h.reader.read(selected, controller.signal),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(cancelled).toBe(true);
		for (const [length, code] of [
			["5", ARTIFACT_REASON.sizeMismatch],
			["536870913", ARTIFACT_REASON.tooLarge],
		] as const) {
			const incomplete = sourceHarness(
				() =>
					new Response(binary, {
						headers: { ...headers, "content-length": length },
					}),
			);
			await expect(
				incomplete.reader.read(selected, signal),
			).rejects.toMatchObject({ code });
		}
	});
});
