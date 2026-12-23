import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type JsonObject, toJson } from "@bufbuild/protobuf";
import { Pact } from "@pact-foundation/pact";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BuildOrigin, BuildRecordSchema } from "../../src/_generated/cd_pb.js";
import {
	createBuildLedger,
	parseBuildManifest,
	writeBuildManifest,
} from "../../src/builds/index.js";
import {
	context,
	MapArtifactVerifier,
	MemoryEventStore,
	RecordingTelemetry,
	TENANT,
} from "../builds/fakes.js";

const AT = "2026-11-12T12:00:00.000Z";
const API =
	"sha256:14c2529eb4498c5d1ffd6915d05bf58a91bdda796af59f41d480d11c099d0479";
const WEB =
	"sha256:4b5e57f6eb2f42b9039b3d1e13929295f231749c510cbe341cd68036d9af97e2";
const OTHER_BYTES = `sha256:${"0".repeat(64)}`;

const artifact = (name: string, digest: string) => ({
	coordinate: `store://${name}`,
	digest,
	ecosystem: "store",
	kind: "ARTIFACT_KIND_WASM_COMPONENT",
	mediaType: "application/wasm",
	name,
	sizeBytes: "1024",
});

const manifest = {
	artifacts: [artifact("api", API), artifact("web", WEB)],
	bindle: "shop",
	declarationHash:
		"sha256:e77d7f3dc257d83b08015aa3dfff96a3539291d11e63129fc16a4d0669c33fca",
	labels: { team: "storefront" },
	provenance: [
		{
			builderId: "https://ci.example.com/builders/default",
			predicateType: "https://slsa.dev/provenance/v1",
			statementDigest:
				"sha256:b111c6e1d318f203063e5c16bab43c108326af0aa2f7b65760c95547a43dbe52",
			subjectDigests: [API, WEB],
			verified: true,
			verifier: "sigstore",
		},
	],
	schemaVersion: "hobo.cd.build-manifest/v1",
	source: {
		builderId: "https://ci.example.com/builders/default",
		ciRunId: "run-42",
		ciSystem: "any-ci",
		commit: "4f2a9c1e0b7d3a5f6e8c9d0a1b2c3d4e5f6a7b8c",
		ref: "refs/heads/main",
		repository: "https://git.example.com/acme/shop",
	},
	subject: "BUILD_SUBJECT_BINDLE",
};

const recorded = {
	schemaVersion: "hobo.cd.build/v1",
	buildId:
		"sha256:39b5f5bbcef32f4e6e8e7cb528482a454c6f22bb1c4377c27a0df9e4f3705fef",
	alias: "wavy-zebra",
	manifest,
	origin: "BUILD_ORIGIN_MANIFEST",
	recordedBy: "user:ops@acme",
	recordedAt: AT,
};

const refused = (...codes: string[]) => ({ ok: false, codes });

function bytes(value: JsonObject): Uint8Array {
	return new TextEncoder().encode(JSON.stringify(value));
}

function sent<T>(content: T): Uint8Array {
	return Buffer.from(String(content));
}

function expected<T>(content: T): JsonObject {
	return JSON.parse(String(content));
}

async function record(document: Uint8Array, apiDigest = API) {
	const artifacts = new MapArtifactVerifier();
	artifacts.register("store://api", apiDigest);
	artifacts.register("store://web", WEB);
	const now = () => Date.parse(AT);
	const ledger = createBuildLedger({
		store: new MemoryEventStore(),
		tenant: TENANT,
		now,
		artifacts,
		telemetry: new RecordingTelemetry(),
	});
	const parsed = parseBuildManifest(document);
	if (!parsed.ok) return parsed;
	return ledger.record(
		{ manifest: parsed.value, origin: BuildOrigin.MANIFEST },
		context(now),
	);
}

function refusal(
	outcome: Awaited<ReturnType<typeof record>>,
): ReturnType<typeof refused> {
	if (outcome.ok) throw new Error("the manifest was accepted");
	return refused(...outcome.reasons.map((reason) => reason.code));
}

describe("hobo.cd.build-manifest/v1 consumer contract", () => {
	let dir = "";
	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), "build-pact-"));
	});
	afterAll(() => rm(dir, { recursive: true, force: true }));

	const pact = () =>
		new Pact({
			consumer: "HoboCdBuildLedger",
			provider: "HoboBuildManifestPublisher",
			dir,
			logLevel: "error",
		});

	it("records a document whose digests verify", async () => {
		await pact()
			.addSynchronousInteraction("record a build manifest whose digests verify")
			.given("every artifact coordinate holds bytes with the declared digest")
			.withRequest((request) => request.withJSONContent(manifest))
			.withResponse((response) => response.withJSONContent(recorded))
			.executeTest(async (message) => {
				const outcome = await record(sent(message.Request.content));
				if (!outcome.ok) throw new Error("the manifest was refused");
				expect(toJson(BuildRecordSchema, outcome.value)).toEqual(
					expected(message.Response[0]?.content),
				);
			});
	});

	it("reads back exactly what writeBuildManifest emits", () => {
		const parsed = parseBuildManifest(bytes(manifest));
		if (!parsed.ok) throw new Error("the manifest was refused");
		expect(
			JSON.parse(new TextDecoder().decode(writeBuildManifest(parsed.value))),
		).toEqual(manifest);
	});

	it("refuses a digest mismatch with the contracted codes", async () => {
		await pact()
			.addSynchronousInteraction(
				"refuse a manifest whose artifact digest does not match its bytes",
			)
			.given("store://api holds different bytes")
			.withRequest((request) => request.withJSONContent(manifest))
			.withResponse((response) =>
				response.withJSONContent(
					refused("build-artifacts-unverified", "artifact-digest-mismatch"),
				),
			)
			.executeTest(async (message) => {
				expect(
					refusal(await record(sent(message.Request.content), OTHER_BYTES)),
				).toEqual(expected(message.Response[0]?.content));
			});
	});

	it("refuses unknown fields with the contracted code", async () => {
		const document = { ...manifest, deployNow: true };
		await pact()
			.addSynchronousInteraction(
				"refuse a manifest with an unknown field instead of dropping it",
			)
			.withRequest((request) => request.withJSONContent(document))
			.withResponse((response) =>
				response.withJSONContent(refused("build-manifest-invalid")),
			)
			.executeTest(async (message) => {
				expect(refusal(await record(sent(message.Request.content)))).toEqual(
					expected(message.Response[0]?.content),
				);
			});
	});

	it("generates one v4 Pact holding every interaction", async () => {
		const files = await readdir(dir);
		expect(files).toHaveLength(1);
		const generated = JSON.parse(
			await readFile(join(dir, files[0] ?? ""), "utf8"),
		);
		expect(generated.metadata.pactSpecification.version).toBe("4.0");
		expect(
			generated.interactions.map((item: { type: string }) => item.type),
		).toEqual(Array(3).fill("Synchronous/Messages"));
	});
});
