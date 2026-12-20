import { ArtifactKind } from "@hobo/cd-core";
import { createArtifactStore } from "@hobo/cd-core/artifacts";
import {
	context,
	MemoryEventStore,
	pinned,
	StaticCredentials,
	T0,
	TENANT,
} from "@hobo/cd-core/testing/artifacts";
import type { HttpTransport } from "@hobo/core";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { describe, expect, it } from "vitest";
import { createS3Backend } from "../src/backend.js";
import { createS3SourceReader } from "../src/source.js";
import { signedByStoreSuite } from "../test/store-pact.js";
import s3PactJson from "./artifacts.pact.json" with { type: "json" };

const pact = parsePactDocument(s3PactJson, "contracts/artifacts.pact.json");
const BYTES = new TextEncoder().encode("hello artifact");
const HEX = "d1cc3064379fca32757730461bd728cb7de430e46a0046aa59ab55c65be7ce3b";
const DIGEST = pinned(`sha256:${HEX}`);
const BLOB = `/hobo-artifacts/blobs/sha256/${HEX}`;
const COMPLETE = `POST ${BLOB}?uploadId=VXBsb2FkIElE`;
const META = {
	name: "api.wasm",
	kind: ArtifactKind.WASM_COMPONENT,
	mediaType: "application/wasm",
} as const;

type BlobState = "absent" | "present";

function blobLifecycle(initial: BlobState): PactLifecycle {
	return {
		initial,
		created: "present",
		creates: [`PUT ${BLOB}`, COMPLETE],
		identity: "client-supplied",
		answers: {
			absent: {
				[`PUT ${BLOB}`]: "put a new blob with a conditional create",
				[`GET ${BLOB}`]: "get a missing blob",
				[`HEAD ${BLOB}`]: "check a missing blob",
			},
			present: {
				[`PUT ${BLOB}`]: "put a blob that already exists",
				[`GET ${BLOB}`]: "get a stored blob",
			},
		},
		transitions: {
			[`PUT ${BLOB}`]: "present",
			[COMPLETE]: "present",
			[`DELETE ${BLOB}`]: "absent",
		},
	};
}

function s3Store(
	http: HttpTransport,
	credentials: StaticCredentials,
	tuning?: Parameters<typeof createS3Backend>[2],
) {
	const config = {
		backend: "s3-compatible" as const,
		endpoint: "https://objects.example.test",
		bucket: "hobo-artifacts",
		region: "us-east-1",
		credentialRef: "vault://cd/artifacts",
		credentials,
		http,
	};
	const deps = { store: new MemoryEventStore(), tenant: TENANT, now: () => T0 };
	return createArtifactStore(
		{ backend: "provider", driver: createS3Backend(config, deps.now, tuning) },
		deps,
	);
}

function storeCredentials() {
	return new StaticCredentials({
		accessKeyId: "AKIDEXAMPLE",
		secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
	});
}

type Scenario = Readonly<{
	name: string;
	interactions: readonly string[];
	initial?: BlobState;
	final?: BlobState;
	drive: (world: PactWorld) => Promise<void>;
}>;

const SCENARIOS: readonly Scenario[] = [
	{
		name: "creates a blob conditionally and reads it back with per-call bucket-scoped credentials",
		initial: "absent",
		final: "present",
		interactions: [
			"put a new blob with a conditional create",
			"get a stored blob",
		],
		drive: async (world) => {
			const credentials = storeCredentials();
			const store = s3Store(world.transport, credentials);
			const ref = await store.put(BYTES, META, context());
			expect(ref.digest).toBe(DIGEST);
			expect(await store.get(DIGEST)).toEqual(BYTES);
			expect(
				credentials.calls.map((call) => `${call.ref} ${call.scope}`),
			).toEqual([
				"vault://cd/artifacts artifact-store:s3:hobo-artifacts",
				"vault://cd/artifacts artifact-store:s3:hobo-artifacts",
			]);
		},
	},
	{
		name: "treats a lost conditional create as the existing blob and verifies it by reading",
		initial: "present",
		final: "present",
		interactions: ["put a blob that already exists", "get a stored blob"],
		drive: async (world) => {
			const ref = await s3Store(world.transport, storeCredentials()).put(
				BYTES,
				META,
				context(),
			);
			expect(ref.digest).toBe(DIGEST);
		},
	},
	{
		name: "reports an absent blob as missing",
		initial: "absent",
		final: "absent",
		interactions: ["get a missing blob", "check a missing blob"],
		drive: async (world) => {
			const store = s3Store(world.transport, storeCredentials());
			expect(await store.get(DIGEST)).toBeUndefined();
			expect(await store.has(DIGEST)).toBe(false);
		},
	},
	{
		name: "deletes a blob",
		initial: "present",
		final: "absent",
		interactions: ["delete a blob"],
		drive: async (world) => {
			await s3Store(world.transport, storeCredentials()).delete(
				DIGEST,
				"operator cleanup",
				context(),
			);
		},
	},
	{
		name: "lists blobs under the digest prefix",
		initial: "present",
		final: "present",
		interactions: ["list blobs"],
		drive: async (world) => {
			const listed: string[] = [];
			for await (const item of s3Store(
				world.transport,
				storeCredentials(),
			).list(new AbortController().signal))
				listed.push(item);
			expect(listed).toEqual([DIGEST]);
		},
	},
	{
		name: "uploads multipart and completes conditionally",
		initial: "absent",
		final: "present",
		interactions: [
			"start a multipart upload",
			"upload part 1",
			"upload part 2",
			"complete a multipart upload conditionally",
		],
		drive: async (world) => {
			const ref = await s3Store(world.transport, storeCredentials(), {
				multipartThresholdBytes: 4,
				partSizeChars: 12,
				maxBlobBytes: 1024,
			}).put(BYTES, META, context());
			expect(ref.digest).toBe(DIGEST);
		},
	},
	{
		name: "pages only the approved prefix and reads an exact external release index version",
		interactions: [
			"list external release inputs",
			"continue listing external release inputs",
			"read the approved release index version",
		],
		drive: async (world) => {
			const credentials = new StaticCredentials({
				accessKeyId: "AKIDEXAMPLE",
				secretAccessKey: "fixture",
			});
			const reader = createS3SourceReader(
				{
					account: "111122223333",
					endpoint: "https://objects.example.test",
					bucket: "publisher-outputs",
					region: "us-east-1",
					prefix: "checkout/",
					credentialRef: "owner://PUBLISHER_READ",
				},
				{
					now: () => T0,
					credentials,
					authorize: async () => true,
					fetch: world.fetchImpl,
				},
			);
			const signal = new AbortController().signal;
			const keys: string[] = [];
			for await (const key of reader.keys(signal)) keys.push(key);
			expect(keys).toEqual(["checkout/app.bin", "checkout/index.json"]);
			const result = await reader.read(
				{ key: "checkout/index.json", versionId: "v+/1" },
				signal,
			);
			expect(new TextDecoder().decode(result.bytes)).toBe(
				'{"version":"2.4.0"}',
			);
			expect(result.mediaType).toBe("application/json");
			expect(credentials.calls).toHaveLength(3);
		},
	},
];

function recorded(description: string) {
	const interaction = pact.interactions.find(
		(item) => item.description === description,
	);
	if (interaction === undefined)
		throw new Error(`pact has no interaction ${description}`);
	return interaction.request;
}

describe("artifact store and release source → S3-compatible object store (artifacts.pact.json)", () => {
	it("drives every interaction the store suite does not", () => {
		expect(
			[
				...new Set(SCENARIOS.flatMap((scenario) => scenario.interactions)),
			].sort(),
		).toEqual(
			pact.interactions
				.filter((item) => !signedByStoreSuite(item))
				.map((item) => item.description)
				.sort(),
		);
	});

	for (const scenario of SCENARIOS) {
		it(scenario.name, async () => {
			const world = pactBackedTransport(
				pact,
				scenario.initial === undefined
					? {}
					: { lifecycle: blobLifecycle(scenario.initial) },
			);
			await scenario.drive(world);
			expect(world.countUnmatched()).toBe(0);
			expect(world.fidelityViolations()).toEqual([]);
			expect(world.calls).toHaveLength(scenario.interactions.length);
			scenario.interactions.forEach((description, index) => {
				const expected = recorded(description);
				const call = world.calls[index];
				expect(call).toMatchObject({
					method: expected.method,
					path: expected.path,
					headers: expected.headers,
				});
				expect(call?.body).toEqual(expected.body);
				expect(
					Object.keys(call?.headers ?? {}).map((name) => name.toLowerCase()),
				).not.toContain("host");
			});
			if (scenario.final !== undefined)
				expect(world.state()).toBe(scenario.final);
		});
	}
});
